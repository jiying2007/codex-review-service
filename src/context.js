'use strict';

const {textSafe}=require('./raw-diff-fallback');

function lineWindow(text, lines, radius) {
  const rows=String(text||'').split(/\r?\n/); if(!rows.length||!lines?.length)return'';
  const ranges=[]; for(const line of lines){const start=Math.max(1,line-radius),end=Math.min(rows.length,line+radius);const last=ranges.at(-1);if(last&&start<=last[1]+1)last[1]=Math.max(last[1],end);else ranges.push([start,end]);}
  return ranges.map(([start,end])=>{const body=rows.slice(start-1,end).map((value,index)=>`${start+index}: ${value}`).join('\n');return `@@ context ${start}-${end} @@\n${body}`;}).join('\n');
}

async function buildReviewContext(gitlab,mr,chunk,config){
 if(!config.contextEnabled||!config.maxContextBytes||!config.maxContextFiles)
   return{blocks:[],bytes:0,complete:true,requested:0,included:0,omitted:[],omittedFiles:[]};
 const blocks=[],omitted=[],includedFiles=new Set(),slices=[];let bytes=0,requested=0;
 const sourceProjectId=Number(mr.source_project_id||mr.project_id),targetProjectId=Number(mr.target_project_id||mr.project_id);
 const headSha=String(mr.diff_refs?.head_sha||mr.sha||''),baseSha=String(mr.diff_refs?.base_sha||'');
 for(const file of chunk.files){
   const sides=[];
   if(!file.deleted_file)
     sides.push({label:'SOURCE_HEAD',projectId:sourceProjectId,path:file.new_path,ref:headSha,lines:file.changedLines?.new||[]});
   if(!file.new_file)
     sides.push({label:'TARGET_BASE',projectId:targetProjectId,path:file.old_path,ref:baseSha,lines:file.changedLines?.old||[]});
   const key=JSON.stringify([file.old_path||'',file.new_path||'']);
   for(const side of sides)if(side.lines.length)slices.push({...side,key});
 }
 slices.sort((a,b)=>Number(b.label==='SOURCE_HEAD')-Number(a.label==='SOURCE_HEAD'));
 for(const side of slices){
     requested++;
     const denied=reason=>omitted.push({path:side.path||'<unknown>',side:side.label,reason});
     if(!side.projectId||!side.ref||!side.path){denied('context_identity_missing');continue;}
     if(!includedFiles.has(side.key)&&includedFiles.size>=config.maxContextFiles){denied('context_file_limit');continue;}
     let raw;
     try{raw=await gitlab.getRepositoryFileRaw(side.projectId,side.path,side.ref);}
     catch{denied('context_fetch_error');continue;}
     if(raw===null){denied('context_missing_file');continue;}
     if(!textSafe(raw)){denied('context_not_text');continue;}
     const window=lineWindow(raw,side.lines,config.contextLines);
     if(!window){denied('context_empty_window');continue;}
     const block='--- '+side.label+': '+side.path+' @ '+side.ref.slice(0,12)+' ---\n'+window;
     const size=Buffer.byteLength(block,'utf8');
     if(bytes+size>config.maxContextBytes){denied('context_budget');continue;}
     blocks.push(block);bytes+=size;includedFiles.add(side.key);
 }
 return{blocks,bytes,complete:omitted.length===0,reason:omitted[0]?.reason||'',
   requested,included:blocks.length,omitted,omittedFiles:[...new Set(omitted.map(item=>item.path))]};
}

module.exports={buildReviewContext,lineWindow};
