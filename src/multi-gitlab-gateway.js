'use strict';

// Public ingress for many isolated internal Service workers, never a
// cross-GitLab API client. The target is chosen by a bounded route segment;
// each worker still authenticates its own raw webhook and project allowlist.
const http = require('node:http');
const { INSTANCE_ID } = require('./multi-gitlab-config');
const { contract } = require('./product-contract');

const MAX_REQUEST_BYTES = 10 * 1024 * 1024;
const PROXY_TIMEOUT_MS = 30000;
const GET_PATHS = new Set(['/health/live','/health/ready','/health/ingress','/health/dependencies','/version','/metrics']);
function response(res, code, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(code, {
    'Content-Type':'application/json; charset=utf-8',
    'Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff',
    'Content-Length': data.length
  });
  res.end(data);
}
function targetFor(method, rawUrl, ids) {
  // Routing identity is the literal HTTP request target. URL parsing would
  // normalize dot segments, absolute-form targets and some encoded aliases
  // before selecting a tenant. Accept only the exact origin-form route.
  if (typeof rawUrl !== 'string' || /[\r\n\0]/.test(rawUrl)) return null;
  if (method === 'POST') {
    const match = /^\/webhooks\/gitlab\/([a-z][a-z0-9-]{0,31})$/.exec(rawUrl);
    if (match && ids.has(match[1])) return {id:match[1], path:'/webhooks/gitlab'};
  }
  if (method === 'GET') {
    const match = /^\/instances\/([a-z][a-z0-9-]{0,31})(\/health\/(?:live|ready|dependencies)|\/metrics|\/version)$/.exec(rawUrl);
    if (match && ids.has(match[1])) return {id:match[1], path:match[2]};
  }
  return null;
}
function proxyHeaders(source, port) {
  const result={host:'127.0.0.1:' + port};
  const blocked=new Set(['host','connection','proxy-authorization','proxy-connection','keep-alive',
    'te','trailer','transfer-encoding','upgrade','x-forwarded-for','x-forwarded-host','x-forwarded-proto']);
  for (const [name,value] of Object.entries(source)) if (!blocked.has(name)) result[name]=value;
  return result;
}
function proxyRequest(req,res,port,path,{timeoutMs=PROXY_TIMEOUT_MS}={}) {
  if (!port) { req.resume(); return response(res,503,{error:'instance_unavailable'}); }
  const announced = Number(req.headers['content-length'] || 0);
  if (!Number.isSafeInteger(announced) || announced < 0 || announced > MAX_REQUEST_BYTES) {
    req.resume();
    return response(res,413,{error:'payload_too_large'});
  }
  let finished=false,bytes=0,upstreamResponse=null;
  const stopUpstream=()=>{
    req.unpipe(proxy);
    upstreamResponse?.destroy();
    proxy.destroy();
  };
  const fail=()=>{
    if(finished)return;
    finished=true;
    stopUpstream();
    req.resume();
    if(res.headersSent)res.destroy();
    else response(res,503,{error:'instance_unavailable'});
  };
  const proxy=http.request({
    hostname:'127.0.0.1', port, method:req.method, path,
    headers:proxyHeaders(req.headers,port)
  },upstream=>{
    upstreamResponse=upstream;
    if(finished){upstream.destroy();return;}
    upstream.on('aborted',fail);
    upstream.on('error',fail);
    const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
    for(const name of ['content-type','content-length'])
      if(upstream.headers[name]!==undefined)headers[name]=upstream.headers[name];
    res.writeHead(upstream.statusCode||502,headers);
    upstream.pipe(res);
  });
  // An idle socket timeout alone cannot bound a worker that trickles bytes.
  // One wall-clock deadline covers request forwarding and response streaming.
  const deadline=setTimeout(fail,timeoutMs);
  deadline.unref?.();
  proxy.on('error',fail);
  res.once('finish',()=>{
    finished=true;
    clearTimeout(deadline);
    if(!req.complete){stopUpstream();req.resume();}
  });
  res.once('close',()=>{
    clearTimeout(deadline);
    if(!res.writableFinished){
      finished=true;
      stopUpstream();
    }
  });
  req.on('data',chunk=>{
    bytes+=chunk.length;
    if(bytes>MAX_REQUEST_BYTES&&!finished){
      finished=true;
      stopUpstream();
      if(!res.headersSent)response(res,413,{error:'payload_too_large'});
      else res.destroy();
      req.resume();
    }
  });
  const abort=()=>{
    if(finished)return;
    finished=true;
    clearTimeout(deadline);
    stopUpstream();
    res.destroy();
  };
  req.on('aborted',abort);
  req.on('error',abort);
  req.pipe(proxy);
}
function workerStatus(port,path,timeout=4000) {
  return new Promise(resolve=>{
    const unavailable={available:false,status:'unavailable'};
    if(!port)return resolve(unavailable);
    let settled=false,deadline=null,upstreamResponse=null;
    const done=value=>{
      if(settled)return;
      settled=true;
      clearTimeout(deadline);
      resolve(value);
    };
    const r=http.get({host:'127.0.0.1',port,path},res=>{
      upstreamResponse=res;
      if(settled){res.destroy();return;}
      res.on('end',()=>done({
        available:res.statusCode===200,
        status:res.statusCode===200?'ready':'degraded'
      }));
      res.on('aborted',()=>done(unavailable));
      res.on('error',()=>done(unavailable));
      res.resume();
    });
    r.on('error',()=>done(unavailable));
    // Bound the entire health probe, not just intervals between socket data.
    deadline=setTimeout(()=>{
      done(unavailable);
      upstreamResponse?.destroy();
      r.destroy();
    },timeout);
    deadline.unref?.();
  });
}
function createMultiGateway({manifest, lookupPort,lookupRestartCount=()=>0}) {
  const ids=new Set(manifest.instances.map(item=>item.id));
  const server=http.createServer({maxHeaderSize:16*1024},async(req,res)=>{
    try {
      const route=targetFor(req.method,req.url,ids);
      if (route) return proxyRequest(req,res,lookupPort(route.id),route.path);
      if (req.method!=='GET' || !GET_PATHS.has(req.url)) {
        req.resume();
        return response(res,404,{error:'not_found'});
      }
      if (req.url==='/health/live') return response(res,200,{status:'ok'});
      if (req.url==='/version') return response(res,200,{
        serviceVersion:contract.serviceVersion,configSchemaVersion:contract.configSchemaVersion,
        mode:'multi-gitlab',instances:[...ids]
      });
      if (req.url==='/metrics') {
        const values=manifest.instances.map(item=>{
          const available=Boolean(lookupPort(item.id));
          return 'codex_review_instance_up{instance="' + item.id + '"} ' + (available?'1':'0');
        });
        const restarts=manifest.instances.map(item=>
          'codex_review_instance_restarts_total{instance="' + item.id + '"} ' +
          Number(lookupRestartCount(item.id)||0));
        const body='# TYPE codex_review_instance_up gauge\n' + values.join('\n') + '\n' +
          '# TYPE codex_review_instance_restarts_total counter\n' +
          restarts.join('\n') + '\n';
        res.writeHead(200,{'Content-Type':'text/plain; version=0.0.4; charset=utf-8',
          'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
        return res.end(body);
      }
      const dependency=req.url==='/health/dependencies';
      const ingress=req.url==='/health/ingress';
      const path=dependency?'/health/dependencies':'/health/ready';
      const checks=await Promise.all(manifest.instances.map(async item=>({
        id:item.id,...(await workerStatus(lookupPort(item.id),path))
      })));
      const readyCount=checks.filter(item=>item.available).length;
      // /health/ready remains the conservative aggregate. /health/ingress
      // qualifies partial service without hiding degraded independent tenants.
      const healthy=ingress?readyCount>0:readyCount===checks.length;
      return response(res,healthy?200:503,{
        status:ingress?(healthy?'routable':'unavailable'):healthy?(dependency?'healthy':'ready'):'degraded',
        readyInstances:readyCount,totalInstances:checks.length,
        instances:checks
      });
    }catch{
      if (!res.headersSent) response(res,503,{error:'gateway_unavailable'});
      else res.destroy();
    }
  });
  server.headersTimeout=10000;
  server.requestTimeout=20000;
  server.keepAliveTimeout=5000;
  server.maxRequestsPerSocket=100;
  server.maxHeadersCount=64;
  return server;
}
module.exports={createMultiGateway,targetFor,proxyHeaders,proxyRequest,workerStatus,MAX_REQUEST_BYTES};
