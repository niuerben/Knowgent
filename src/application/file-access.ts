import { realpath, stat, mkdir, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { SqliteLearningStore } from '../adapters/sqlite-learning-store.ts';
import { inside, resolvedFile, extract, tree } from '../adapters/local-files.ts';
import { documentInfo, documentSearch, documentRead, documentView, type DocumentReadOptions } from '../adapters/document-engine.ts';
import type { PermissionMode } from './settings.ts';
import { ApplicationError } from './errors.ts';

interface Grant {sessionId:string;courseId:string;path:string}
export interface SavedAttachment {path:string;name:string;mime:string;size:number;isImage:boolean}

const SENSITIVE_NAME=/^(auth\.json|\.env(\..+)?|.*\.key|.*\.pem)$/i;

export class FileAccess {
  private readonly store:SqliteLearningStore;
  private readonly protectedRoot?:string;
  private readonly getMode:()=>PermissionMode;
  constructor(store:SqliteLearningStore,protectedRoot?:string,getMode:()=>PermissionMode=()=>'auto'){
    this.store=store;this.protectedRoot=protectedRoot;this.getMode=getMode;
  }
  attachmentsDir(courseId:string):string|undefined{
    return this.protectedRoot?join(this.protectedRoot,'attachments',courseId):undefined;
  }
  async assertPublic(path:string):Promise<void>{
    const actual=await realpath(path);
    const name=basename(actual);
    if(SENSITIVE_NAME.test(name))throw new ApplicationError('FORBIDDEN','认证与密钥文件不作为教学资料开放。');
    if(this.protectedRoot){
      const root=await realpath(this.protectedRoot);
      if(inside(root,actual)){
        const attachBase=resolve(root,'attachments');
        if(!inside(attachBase,actual))throw new ApplicationError('FORBIDDEN','应用内部数据和认证文件不作为教学资料开放。');
      }
    }
  }
  private scope(id:string){
    const s=this.store.sessions().find(s=>s.view.id===id);
    const c=s&&this.store.course(s.view.courseId);
    if(!s||!c||this.store.object('deleting',id)||this.store.object('deleting',c.id))throw new ApplicationError('NOT_FOUND','目标会话不存在。');
    return {s,c};
  }
  async authorize(id:string,path:string,confirmExternal:boolean):Promise<Grant>{
    const {s,c}=this.scope(id);
    if(!c.workspace)throw new ApplicationError('NOT_FOUND','目标会话无可用工作区。');
    const root=await realpath(c.workspace), actual=await resolvedFile(path,root);
    await this.assertPublic(actual);
    const attachDir=this.attachmentsDir(c.id);
    const inAttachments=attachDir?inside(resolve(attachDir),actual):false;
    if(!inside(root,actual)&&!inAttachments&&!confirmExternal)throw new ApplicationError('FORBIDDEN',`需要用户逐文件确认：${actual}；会话：${id}`);
    if(!(await stat(actual)).isFile())throw new ApplicationError('INVALID_INPUT','只能授权具体文件。');
    this.scope(id);
    const grant={sessionId:id,courseId:s.view.courseId,path:actual};this.store.put('grant',`${id}:${actual.toLowerCase()}`,c.id,grant);return grant;
  }
  async saveAttachment(id:string,file:{name:string;mime?:string;data:Buffer}):Promise<SavedAttachment>{
    const {s,c}=this.scope(id);
    if(!this.protectedRoot)throw new ApplicationError('NOT_SUPPORTED','当前运行模式不支持保存上传附件。');
    if(!file.data.length||file.data.length>20*1024*1024)throw new ApplicationError('INVALID_INPUT','单个附件大小需在 1B 至 20MB 之间。');
    const dir=this.attachmentsDir(c.id)!;
    await mkdir(dir,{recursive:true});
    const rawName=basename(file.name||'attachment').replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').slice(0,120)||'attachment';
    const storedName=`${randomUUID().slice(0,8)}-${rawName}`;
    const fullPath=join(dir,storedName);
    await writeFile(fullPath,file.data);
    const actual=await realpath(fullPath);
    const grant={sessionId:id,courseId:s.view.courseId,path:actual};
    this.store.put('grant',`${id}:${actual.toLowerCase()}`,c.id,grant);
    const mime=file.mime||'application/octet-stream';
    return {path:actual,name:rawName,mime,size:file.data.length,isImage:mime.startsWith('image/')};
  }
  grants(id:string){this.scope(id);return this.store.objects<Grant>('grant').filter(g=>g.sessionId===id);}
  revoke(id:string,path:string):void{this.scope(id);for(const g of this.grants(id))if(g.path===path)this.store.remove('grant',`${id}:${g.path.toLowerCase()}`);}
  async list(id:string,subpath='.'):Promise<{mode:PermissionMode;workspace?:string;entries:Array<{name:string;directory:boolean}>;grants:string[]}>{
    const {c}=this.scope(id), mode=this.getMode();
    const granted=this.grants(id).map(g=>g.path);
    if(!c.workspace||mode==='strict')return {mode,workspace:c.workspace,entries:[],grants:granted};
    const entries=await tree(c.workspace,subpath||'.');
    return {mode,workspace:c.workspace,entries:entries.filter(e=>!SENSITIVE_NAME.test(e.name)&&e.name!=='.git'),grants:granted};
  }
  async resolveReadable(id:string,path:string):Promise<string>{
    const {c}=this.scope(id), mode=this.getMode();
    const baseDir=c.workspace?await realpath(c.workspace):process.cwd();
    const actual=await resolvedFile(path,baseDir);
    await this.assertPublic(actual);
    const grant=this.store.object<Grant>('grant',`${id}:${actual.toLowerCase()}`);
    if(grant&&grant.path===actual&&await realpath(grant.path)===actual)return actual;
    const attachDir=this.attachmentsDir(c.id);
    if(attachDir&&inside(resolve(attachDir),actual))return actual;
    if(c.workspace&&inside(baseDir,actual)&&(mode==='auto'||mode==='turbo'))return actual;
    if(mode==='turbo')return actual;
    throw new ApplicationError('FORBIDDEN',mode==='strict'?'严格模式下此会话没有该文件的读取授权。':'此文件位于课程工作区外，请授权或切换至完全开放模式。');
  }
  async read(id:string,path:string):Promise<{path:string;text:string}>{
    return extract(await this.resolveReadable(id,path));
  }
  async info(id:string,path:string){return documentInfo(await this.resolveReadable(id,path));}
  async search(id:string,path:string,query:string,maxHits?:number){return documentSearch(await this.resolveReadable(id,path),query,maxHits);}
  async readRange(id:string,path:string,opts?:DocumentReadOptions){return documentRead(await this.resolveReadable(id,path),opts);}
  async view(id:string,path:string,opts?:{page?:number;slide?:number}){return documentView(await this.resolveReadable(id,path),opts);}
}
