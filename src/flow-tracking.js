'use strict';

const FLOW_EVENTS=Object.freeze([
  'gitlab.pipeline.succeeded',
  'gitlab.pipeline.failed',
  'gitlab.pipeline.canceled',
  'gitlab.pipeline.skipped',
  'gitlab.mr.opened',
  'gitlab.mr.merged',
  'gitlab.mr.closed',
  'gitlab.tag.created',
  'gitlab.tag.deleted',
  'gitlab.branch.created',
  'gitlab.branch.deleted',
  'gitlab.push.committed'
]);
const ZERO_SHA=/^0{40,64}$/;
const PIPELINE_EVENT={success:'gitlab.pipeline.succeeded',failed:'gitlab.pipeline.failed',canceled:'gitlab.pipeline.canceled',cancelled:'gitlab.pipeline.canceled',skipped:'gitlab.pipeline.skipped'};
const MR_EVENT={open:'gitlab.mr.opened',reopen:'gitlab.mr.opened',merge:'gitlab.mr.merged',close:'gitlab.mr.closed'};
function canonicalUtc(value){const date=value?new Date(value):new Date();return Number.isNaN(date.getTime())?new Date().toISOString():date.toISOString();}
function clean(value,max=300){return String(value??'').replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim().slice(0,max);}
function safeUrl(value){try{const url=new URL(String(value||''));return ['http:','https:'].includes(url.protocol)&&!url.username&&!url.password&&!url.hash?url.toString():'';}catch{return'';}}
function globRegex(pattern){const escaped=String(pattern).replace(/[.+^${}()|[\]\\]/g,'\\$&').replace(/\*/g,'.*').replace(/\?/g,'.');return new RegExp(`^${escaped}$`);}
function matches(value,patterns){return !patterns?.length||patterns.some(pattern=>globRegex(pattern).test(String(value||'')));}
function matchesInsensitive(value,patterns){const normalized=String(value||'').toLowerCase();return !patterns?.length||patterns.some(pattern=>globRegex(String(pattern).toLowerCase()).test(normalized));}
function projectIdOf(payload){return Number(payload?.project?.id||payload?.project_id||0)||null;}
function actorOf(payload){return clean(payload?.user?.name||payload?.user_name||payload?.user?.username||payload?.user_username||'',120);}
function actorIdentityOf(payload){return clean(payload?.user?.username||payload?.user_username||payload?.user?.name||payload?.user_name||'',120);}
function projectUrl(payload){return safeUrl(payload?.project?.web_url||payload?.repository?.homepage||'');}
function projectNameOf(payload){return clean(payload?.project?.path_with_namespace||payload?.project?.path||payload?.project?.name||payload?.repository?.name||'',240);}
function actionFromRef(before,after){if(ZERO_SHA.test(String(before||'')))return'create';if(ZERO_SHA.test(String(after||'')))return'delete';return'update';}
function selectedJobs(builds,config){const jobs=Array.isArray(builds)?builds:[],mode=config?.mode||'failed-only';if(mode==='none')return[];const selected=jobs.filter(job=>matches(job?.name,config?.patterns||['*'])).filter(job=>mode==='all'||String(job?.status||'')==='failed').slice(0,config?.maxItems||10);return selected.map(job=>Object.freeze({name:clean(job?.name,120),stage:clean(job?.stage,80),status:clean(job?.status,40),failureReason:clean(job?.failure_reason,160),durationMs:Number.isFinite(Number(job?.duration))?Math.max(0,Math.round(Number(job.duration)*1000)):0,url:safeUrl(job?.url||job?.web_url||'')}));}
function isMergeCommit(commit){if(Array.isArray(commit?.parent_ids))return commit.parent_ids.length>1;const text=String(commit?.title||commit?.message||'').trim();return /^merge(?:\s|:)/i.test(text);}
function selectedCommits(items,config){const commits=Array.isArray(items)?items:[],maxItems=Number(config?.maxCommits||0);if(maxItems<=0)return[];return commits.filter(commit=>config?.includeMergeCommits!==false||!isMergeCommit(commit)).slice(0,maxItems).map(commit=>{const sha=clean(commit?.id||commit?.sha||'',64),message=config?.includeCommitMessage===false?'':clean(commit?.title||String(commit?.message||'').split(/\r?\n/,1)[0],180);return Object.freeze({sha,shortSha:sha.slice(0,12),message,author:clean(commit?.author?.name||commit?.author_name||'',120),url:safeUrl(commit?.url||'')});});}
function pipelineEvent(payload,config){const attrs=payload?.object_attributes||{},id=Number(attrs.id||payload?.pipeline_id||0)||null,status=String(attrs.status||'').toLowerCase(),ref=clean(attrs.ref||'',255),source=clean(attrs.source||'',80),headSha=clean(attrs.sha||payload?.commit?.sha||'',64);if(!id||!status)return null;if(!matches(ref,config.refs)||!matches(source,config.sources))return null;const eventType=PIPELINE_EVENT[status]||null,notify=Boolean(eventType&&config.statuses.includes(status==='cancelled'?'canceled':status));const base=projectUrl(payload);return Object.freeze({kind:'pipeline',externalId:String(id),state:status,projectId:projectIdOf(payload),projectName:projectNameOf(payload),eventType:notify?eventType:null,occurredAt:canonicalUtc(attrs.finished_at||attrs.updated_at||attrs.created_at),ref,source,headSha,url:safeUrl(attrs.url)||(base?`${base}/-/pipelines/${id}`:''),title:`Pipeline #${id}`,actor:actorOf(payload),durationMs:Number.isFinite(Number(attrs.duration))?Math.max(0,Math.round(Number(attrs.duration)*1000)):0,jobs:selectedJobs(payload?.builds,config.jobs)});}
function mergeRequestEvent(payload,config){const attrs=payload?.object_attributes||{},iid=Number(attrs.iid||0)||null,action=String(attrs.action||'').toLowerCase(),eventType=MR_EVENT[action]||null;if(!iid||!eventType||!config.actions.includes(action))return null;return Object.freeze({kind:'merge_request',externalId:String(iid),state:action,projectId:projectIdOf(payload),projectName:projectNameOf(payload),eventType,occurredAt:canonicalUtc(attrs.updated_at||attrs.created_at),ref:clean(attrs.source_branch||'',255),source:'merge_request',url:safeUrl(attrs.url),title:clean(attrs.title||`Merge Request !${iid}`,300),actor:actorOf(payload),mrIid:iid,sourceBranch:clean(attrs.source_branch||'',255),targetBranch:clean(attrs.target_branch||'',255),durationMs:0,jobs:[]});}
function tagEvent(payload,config){const ref=String(payload?.ref||''),tag=clean(ref.replace(/^refs\/tags\//,''),255),action=actionFromRef(payload?.before,payload?.after);if(!ref.startsWith('refs/tags/')||action==='update'||!config.actions.includes(action)||!matches(tag,config.patterns))return null;return Object.freeze({kind:'tag',externalId:tag,state:action,projectId:projectIdOf(payload),eventType:action==='create'?'gitlab.tag.created':'gitlab.tag.deleted',occurredAt:canonicalUtc(payload?.event_created_at),ref:tag,source:'tag_push',url:projectUrl(payload)?`${projectUrl(payload)}/-/tags/${encodeURIComponent(tag)}`:'',title:`Tag ${tag}`,actor:actorOf(payload),durationMs:0,jobs:[]});}
function branchEvent(payload,config){const ref=String(payload?.ref||''),branch=clean(ref.replace(/^refs\/heads\//,''),255),action=actionFromRef(payload?.before,payload?.after);if(!ref.startsWith('refs/heads/')||action==='update'||!config.actions.includes(action)||!matches(branch,config.patterns))return null;return Object.freeze({kind:'branch',externalId:branch,state:action,projectId:projectIdOf(payload),eventType:action==='create'?'gitlab.branch.created':'gitlab.branch.deleted',occurredAt:canonicalUtc(payload?.event_created_at),ref:branch,source:'push',url:projectUrl(payload)?`${projectUrl(payload)}/-/tree/${encodeURIComponent(branch)}`:'',title:`Branch ${branch}`,actor:actorOf(payload),durationMs:0,jobs:[]});}
function commitPushEvent(payload,config){const ref=String(payload?.ref||''),branch=clean(ref.replace(/^refs\/heads\//,''),255),action=actionFromRef(payload?.before,payload?.after);if(!ref.startsWith('refs/heads/')||action!=='update')return null;if(!matches(branch,config.refs)||(config.excludeRefs?.length&&matches(branch,config.excludeRefs)))return null;const identity=actorIdentityOf(payload);if(config.ignoreUsers?.length&&matchesInsensitive(identity,config.ignoreUsers))return null;const beforeSha=clean(payload?.before||'',64),afterSha=clean(payload?.after||payload?.checkout_sha||'',64);if(!beforeSha||!afterSha||ZERO_SHA.test(beforeSha)||ZERO_SHA.test(afterSha))return null;const commits=selectedCommits(payload?.commits,config),rawTotal=Number(payload?.total_commits_count),commitCount=Number.isFinite(rawTotal)&&rawTotal>=0?Math.round(rawTotal):(Array.isArray(payload?.commits)?payload.commits.length:0),base=projectUrl(payload),last=Array.isArray(payload?.commits)&&payload.commits.length?payload.commits[payload.commits.length-1]:null;return Object.freeze({kind:'commit_push',externalId:branch,state:afterSha,notificationStatus:'committed',projectId:projectIdOf(payload),eventType:'gitlab.push.committed',occurredAt:canonicalUtc(payload?.event_created_at||last?.timestamp),ref:branch,source:'push',url:base?`${base}/-/compare/${beforeSha}...${afterSha}`:'',title:`Push to ${branch}`,actor:actorOf(payload),actorIdentity:identity,beforeSha,afterSha,commitCount,displayedCommitCount:commits.length,omittedCommitCount:Math.max(0,commitCount-commits.length),commits,durationMs:0,jobs:[]});}
function normalizeFlowEvent(payload,headers,config){if(!config?.flowTrackingEnabled)return null;const kind=String(payload?.object_kind||'').toLowerCase();let flow=null;if(kind==='pipeline'&&config.flowPipeline.enabled)flow=pipelineEvent(payload,config.flowPipeline);else if(kind==='merge_request'&&config.flowMergeRequest.enabled)flow=mergeRequestEvent(payload,config.flowMergeRequest);else if(kind==='tag_push'&&config.flowTag.enabled)flow=tagEvent(payload,config.flowTag);else if(kind==='push'){if(config.flowPush.enabled)flow=branchEvent(payload,config.flowPush);if(!flow&&config.flowCommitPush?.enabled)flow=commitPushEvent(payload,config.flowCommitPush);}return flow?Object.freeze({...flow,projectName:projectNameOf(payload)}):null;}
function notificationEvent(flow,previousStatus){return Object.freeze({type:flow.eventType,occurredAt:flow.occurredAt,projectId:Number(flow.projectId||0),projectName:clean(flow.projectName||'',240),mrIid:Number(flow.mrIid||0),title:flow.title,url:flow.url,actor:flow.actor,ref:flow.ref,source:flow.source,flowKind:flow.kind,externalId:flow.externalId,status:flow.notificationStatus||flow.state,previousStatus:previousStatus||'',sourceBranch:flow.sourceBranch||'',targetBranch:flow.targetBranch||'',headSha:flow.headSha||flow.afterSha||'',beforeSha:flow.beforeSha||'',afterSha:flow.afterSha||'',commitCount:Number(flow.commitCount||0),displayedCommitCount:Number(flow.displayedCommitCount||0),omittedCommitCount:Number(flow.omittedCommitCount||0),commits:flow.commits||[],durationMs:flow.durationMs||0,jobs:flow.jobs||[],verdict:flow.notificationStatus||flow.state,coverageComplete:false,findingCounts:{critical:0,high:0,medium:0,low:0,info:0},findingCount:0,topFindings:[]});}
class FlowTracker{
  constructor({config,store,planNotificationActions,logger=console}){this.config=config;this.store=store;this.planNotificationActions=planNotificationActions;this.logger=logger;}
  refreshConfig(config){this.config=config;}
  handle(payload,headers,webhookId){
    let flow=normalizeFlowEvent(payload,headers,this.config);if(flow&&!flow.projectName)flow=Object.freeze({...flow,projectName:projectNameOf(payload)});
    if(!flow||!flow.projectId||!this.config.gitlabProjectAllowlist?.has(Number(flow.projectId)))return{status:'ignored'};
    if(!flow.mrIid&&['commit_push','pipeline'].includes(flow.kind)){const relatedMrIid=this.store.relatedMrIid?.(flow.projectId,flow.ref,flow.afterSha||flow.headSha||'',86400000);if(relatedMrIid)flow=Object.freeze({...flow,mrIid:relatedMrIid});}
    let planned=[];
    const transition=this.store.transitionFlowState({projectId:flow.projectId,flowType:flow.kind,externalId:flow.externalId,ref:flow.ref,status:flow.state,deliveryIdentity:webhookId},state=>{
      if(!flow.eventType)return[];
      const event=notificationEvent(flow,state.previousStatus),runKey=`flow:${flow.projectId}:${flow.kind}:${flow.externalId}:${state.revision}`;
      planned=this.planNotificationActions(this.config,event,runKey);
      return planned;
    });
    if(!transition.changed)return{status:'flow_duplicate'};
    if(flow.kind==='commit_push'){this.store.coalesceCommitPushNotifications?.(flow.projectId,flow.ref,30000);this.store.finalizeCommitPushAggregation?.(flow.projectId,flow.ref);}
    if(!flow.eventType)return{status:'tracked'};
    const notifications=Number(transition.notificationCount??planned.length);
    this.logger.info?.({event:'gitlab_flow_transition',projectId:flow.projectId,kind:flow.kind,externalId:flow.externalId,previousStatus:transition.previousStatus||null,status:flow.state,eventType:flow.eventType,notifications});
    return{status:notifications?'notified':'tracked',eventType:flow.eventType,notifications};
  }
}
module.exports={FLOW_EVENTS,PIPELINE_EVENT,MR_EVENT,FlowTracker,normalizeFlowEvent,notificationEvent,matches,matchesInsensitive,canonicalUtc,selectedJobs,selectedCommits,isMergeCommit,commitPushEvent};
