// Read-only recapture of an existing walkthrough script, for drift detection.
// Import-safe: no side effects at import (Playwright is imported lazily inside captureRun).
// It never writes to scripts/ or out/, never types into the page, never reads .env.
//
// CLI:
//   node tools/drift/capture.mjs --script scripts/X.script.json --out /abs/NEW-run-directory \
//     [--profile /abs/.browser-profile-drift]
// Default profile: <repo>/.browser-profile-drift, signed in unattended by academy-login.mjs
// (ensureAcademySession) before capturing; any non-success session status fails closed.
// The run directory must not exist. Writes run.json, step-NN-today.png, requests.json.
import {mkdirSync,writeFileSync,existsSync,readFileSync} from 'node:fs';
import {resolve,join,basename,dirname} from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {ensureAcademySession,ensureTenantSession} from './academy-login.mjs';
import {getTenant,tenantForProfile,tenantProfileDir,detectScriptTenant,TENANTS} from './tenants.mjs';
import {decodePng} from './compare.mjs';
import {disambiguateTarget,lumaPlane} from './disambiguate.mjs';
import {EXCEPTION_STATUS_LABELS,closedCounterTarget,isClosedCounterEvidence,statusCounterEvidence,closedFilterWitness,closedRecordWitness} from './status-counter.mjs';

export const REPO=resolve(dirname(fileURLToPath(import.meta.url)),'..','..');
export const DEFAULT_PROFILE=join(REPO,'.browser-profile-drift');
export const SESSION_OK=Object.freeze(['already_signed_in','signed_in']);
export const VIEWPORT=Object.freeze({width:1600,height:900});
// ---------- recorded geometry ----------
// Each replay uses the browser window its video was recorded in. Extension recordings were made at the author's own
// window size and pixel ratio (e.g. 1626x1137 CSS px at 1.33 = 2168x1516 frames); a 1600x900 replay of those differs in
// every slide's size (viewport_changed, never repairable) and layout. Accepted only when the recorded frames prove it:
// the most common target-hint viewport times the most common step dpr is the most common recorded frame size (±2 px).
// Anything else replays at the default 1600x900 @1, as before. (Boxes in run.json stay CSS px: compare.mjs scales them
// by deviceScaleFactor; the renderer scales hint boxes by frame width / hint viewport width.)
// The AI recorder (tools/ai-record.mjs) stores the window as target.viewport and no pixel ratio. Its frames are always
// 1600x900, so the frame size alone says nothing: a recorder profile whose browser zoom is 80% lays the page out
// 2000x1125 CSS px wide and records that in 1600x900 frames. Replayed at 1600x900 @1 every slide of such a video
// differs in scale and layout and reads as a redesign. With no recorded ratio, the one ratio that turns the recorded
// window into the recorded frame on both axes is used (2000x1125 @0.8 = 1600x900), on the same proof as above.
export function recordedStepViewport(step){
  const vp=step?.target?.hint?.viewport??step?.target?.viewport,w=Number(vp?.w??vp?.width),h=Number(vp?.h??vp?.height);
  return Number.isInteger(w)&&Number.isInteger(h)&&w>0&&h>0?{w,h}:null;
}
// M7 P3: a Motion drawn slide's script step (tools/motion-script.mjs `inert`: drawn:true, capture:false). Classic scripts
// never carry `drawn`, so classic replay (including capture:false actions) is unchanged.
export const DRAWN_LABEL='drawn, not checked';
export function isDrawnStep(step){return step?.drawn===true;}
export function drawnRow(step){return {index:step.index,action:step.action,url:step.url??null,route:step.route??null,recordedMedia:null,
  status:'drawn_not_checked',label:DRAWN_LABEL,checked:false,source:'drawn',motionSceneId:step.motionSceneId??null,
  reason:step.drawnReason?`drawn slide: ${String(step.drawnReason).slice(0,200)}`:'drawn slide: no interface to replay'};}
export function recordedGeometry(script,{frameSize=null}={}){
  const fallback=(reason)=>({viewport:{...VIEWPORT},deviceScaleFactor:1,source:'default',reason});
  const count=new Map(),inc=(k,v)=>{const m=count.get(k)??new Map();m.set(v,(m.get(v)??0)+1);count.set(k,m);};
  const mode=(k)=>[...(count.get(k)??[])].sort((a,b)=>b[1]-a[1])[0]?.[0]??null;
  for(const st of script?.steps??[]){
    const sv=recordedStepViewport(st),key=sv?`${sv.w}x${sv.h}`:null;
    if(key)inc('vp',key);
    // A ratio belongs to the window it was recorded with (a video can hold slides from two recording sessions).
    if(Number.isFinite(st?.dpr)&&st.dpr>0){inc('dpr',st.dpr);inc(`dpr@${key??'-'}`,st.dpr);}
    if(frameSize&&st?.media?.pre){let f=null;try{f=frameSize(st.media.pre);}catch{}if(f?.width>0&&f?.height>0)inc('frame',`${f.width}x${f.height}`);}
  }
  const frame=mode('frame'),vp=mode('vp');
  if(!frame)return fallback('no_recorded_frames');
  const [fw,fh]=frame.split('x').map(Number);
  const atDefault=fw===VIEWPORT.width&&fh===VIEWPORT.height;
  if(!vp)return fallback(atDefault?'recorded_at_default':'no_recorded_viewport');
  const [w,h]=vp.split('x').map(Number);
  if(atDefault&&w===VIEWPORT.width&&h===VIEWPORT.height)return fallback('recorded_at_default');
  // Recorded ratio: from the slides with this window, else from slides with no window of their own. A ratio recorded
  // with another window says nothing about this one. null = none recorded (AI recorder): the frames alone decide it.
  const dpr=mode(`dpr@${vp}`)??mode('dpr@-');
  // Chrome's frame is round(CSS size x ratio). The extension stores the CSS width truncated (a 1621.5 px window is
  // "1621"), so at 4/3 some recorded frames (2162x1516, 2054x1550) are no whole-pixel viewport's; a ratio within 0.005 of
  // the recorded one that reproduces the exact frame keeps the same CSS layout and matches the recording pixel for pixel.
  // A truncated size means the true one is in [n, n+1): one extra CSS px per axis is tried too (90%-zoom recordings).
  let fit=null;
  for(const [W,H] of [[w,h],[w+1,h],[w,h+1],[w+1,h+1]]){
    const d=[dpr,fw/W,fh/H].find(c=>Number.isFinite(c)&&c>0&&(dpr==null||Math.abs(c-dpr)<=0.005)&&Math.round(W*c)===fw&&Math.round(H*c)===fh);
    if(d!=null){fit={W,H,d};break;}}
  if(!fit)return fallback(`unproven:${vp}@${dpr??'?'}!=${frame}`);
  const adj=[dpr==null?'ratio from the frames':fit.d!==dpr?`recorded ratio ${Math.round(dpr*1e5)/1e5}`:null,fit.W!==w||fit.H!==h?`recorded viewport ${vp}`:null].filter(Boolean).join(', ');
  return {viewport:{width:fit.W,height:fit.H},deviceScaleFactor:fit.d,source:'recording',reason:`${fit.W}x${fit.H}@${Math.round(fit.d*1e5)/1e5}=${frame}${adj?` (${adj})`:''}`};
}
/** Frame size from a PNG header (no decode). */
export function pngFrameSize(file){const b=readFileSync(file);
  return b.length>=24&&b.readUInt32BE(0)===0x89504e47&&b.toString('ascii',12,16)==='IHDR'?{width:b.readUInt32BE(16),height:b.readUInt32BE(20)}:null;}
export const LIMITS=Object.freeze({stepMs:60_000,totalMs:5*60_000,settleMs:1500,idleMs:15_000,manualLoginMs:10*60_000,loadingWaitMs:15_000});
export const APP_BASE='https://app.hadrius.com';
// Same regex as tools/ai-record.mjs (LOGIN_PATH_RE); duplicated because importing ai-record pulls in
// coverage-scan/upload-fixtures.
export const LOGIN_PATH_RE=/\/(login|log-in|signin|sign-in|auth|sso|oauth|callback|mfa|verify|password)(\/|$|\?)/i;

const clean=(s)=>String(s??'').replace(/\s+/g,' ').trim();
const DATE_SRC=String.raw`\b(?:\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{4}-\d{2}-\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? \d{1,2}(?:st|nd|rd|th)?,? \d{4})\b`;
const REL_SRC=String.raw`\b\d+\s+(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?)\s+ago\b|\bjust now\b|\byesterday\b`;
const TIME_SRC=String.raw`\b\d{1,2}:\d{2}(?::\d{2})?\s?(?:am|pm)?\b`;
export const DYNAMIC_SOURCES=Object.freeze({date:DATE_SRC,relative_time:REL_SRC,time:TIME_SRC});
export function dynamicTextKind(text){for(const [k,src] of Object.entries(DYNAMIC_SOURCES))if(new RegExp(src,'i').test(text??''))return k;return null;}
export function normalizeName(s){return clean(s).toLowerCase().replace(new RegExp(DATE_SRC,'gi'),'<date>').replace(new RegExp(TIME_SRC,'gi'),'<time>').replace(new RegExp(REL_SRC,'gi'),'<rel>');}

// ---------- request guard ----------
const ABORT_PATH_RE=/(create|update|delete|archive|mutation|mutate|remove|destroy|upsert)/i;
// A read-sounding path name is NOT evidence of a read: hadrius_backend has POST .../search/email/messages/exports/
// (creates an export) and .../search/email/messages/saved/ (creates a saved search). Such POSTs are aborted
// ('unverified_read_named_post'); only the explicit list below passes.
const READ_PATH_RE=/(^|[/_-])(search|list|query|filter|count|lookup|batch-get|get)([/_.-]|$)/i;
// POSTs the app uses purely to read, each confirmed in hadrius_backend:
// - POST /api/company/<id>/library/audience/compute/ -> document_library/views_audience.py
//   post_compute_library_audience (@non_mutating, @no_audit_trail, validated_api read_only=True).
// - POST /api/company/<id>/comms-review/search/email/(messages|conversations)/ -> comms_review/src/email/search/
//   views_email_search.py post_search_email_messages / post_search_email_conversations (@non_mutating, @no_audit_trail,
//   validated_api read_only=True). The sibling .../messages/exports/ and .../messages/saved/ are writes and do not match.
// - POST /api/company/<id>/disclosures/audience/compute/ -> disclosures/views_audience.py post_compute_disclosure_audience
//   (@no_audit_trail, @non_mutating, validated_api read_only=True; hadrius_backend main 743bef3a70, 2026-11-08): the assign
//   wizard / reviewer picker audience preview.
// - POST /api/company/<id>/certifications/audience/compute/ -> certifications/views.py post_compute_audience (@no_audit_trail,
//   @non_mutating, validated_api read_only=True; hadrius_backend, verified 2026-11-18): the campaign builder's audience count.
export const KNOWN_READ_POSTS=Object.freeze([/^\/api\/company\/\d+\/library\/audience\/compute\/?$/,/^\/api\/company\/\d+\/disclosures\/audience\/compute\/?$/,
  /^\/api\/company\/\d+\/certifications\/audience\/compute\/?$/,
  /^\/api\/company\/\d+\/comms-review\/search\/email\/(messages|conversations)\/?$/]);
// Sign-in only: users/views.py post_sign_in_lookup reads for a registered address (writes a TriedEmail row only for
// unknown addresses), so it passes only while signing in, never during a replay.
const SIGN_IN_LOOKUP_RE=/^\/api\/users\/sign-in-lookup\/?$/;
// The live app's backend is api.hadrius.com (observed Nov 2026; hadriusapi.com before), the SPA is app.hadrius.com.
const isAppHost=(h)=>['hadrius.com','hadriusapi.com'].some(d=>h===d||h.endsWith('.'+d));
const isCognitoHost=(h)=>/^cognito-(idp|identity)\.[a-z0-9-]+\.amazonaws\.com$/.test(h);
function header(headers,name){if(!headers)return undefined;for(const [k,v] of Object.entries(headers))if(k.toLowerCase()===name)return v;return undefined;}
function graphqlOps(postData){let body;try{body=JSON.parse(postData??'');}catch{return null;}const list=Array.isArray(body)?body:[body];const ops=[];
  for(const b of list){if(!b||typeof b!=='object'||typeof b.query!=='string')return null;ops.push(b.query.replace(/#[^\n]*/g,'').trim());}return ops;}
/** -> {decision:'allow'|'allow_logged'|'block'|'abort', reason}. mode 'manual_login' is used only while a
 *  human signs in by hand in the visible window: Cognito auth flows pass; app writes are still blocked.
 *  mode 'auto_login' (academy-login.mjs inside capture): Cognito auth + hosted-UI POSTs pass, all other
 *  third-party POSTs (analytics, Sentry) and app writes are blocked. */
// Analytics beacons the app fires on every page view (observed: 4 per pilot recapture). Still ABORTED at the
// network layer (never reach the server) but they do not fail the video; everything else unknown does.
export const TELEMETRY_PATH_RE=/^\/api\/users\/analytics\/\d+\/track-event\/?$/;
const allowMatch=(entry,{method,host,path,postData})=>{if(typeof entry==='function')return entry({method,host,path,postData});
  if(!entry||typeof entry!=='object')return false;if(entry.method&&String(entry.method).toUpperCase()!==method)return false;
  if(entry.host&&entry.host!==host)return false;if(entry.path!=null&&entry.path!==path)return false;if(entry.pathRe&&!new RegExp(entry.pathRe).test(path))return false;
  return entry.path!=null||!!entry.pathRe;};
export function classifyRequest({method,url,postData,headers},{mode='recapture',allow=[]}={}){
  const m=String(method||'GET').toUpperCase();
  if(m==='GET'||m==='HEAD'||m==='OPTIONS')return {decision:'allow',reason:'read_method'};
  let u;try{u=new URL(url);}catch{return {decision:'block',reason:'unparsable_url'};}
  if(!/^https?:$/.test(u.protocol))return {decision:'allow',reason:'non_network_scheme'};
  const host=u.hostname.toLowerCase(),path=u.pathname;
  if(isCognitoHost(host)){
    const target=String(header(headers,'x-amz-target')??'');let body={};try{body=JSON.parse(postData??'{}');}catch{}
    if(/\.GetTokensFromRefreshToken$/.test(target))return {decision:'allow_logged',reason:'cognito_token_refresh'};
    if(/\.InitiateAuth$/.test(target)&&/^REFRESH_TOKEN(_AUTH)?$/.test(body.AuthFlow??''))return {decision:'allow_logged',reason:'cognito_token_refresh'};
    if(/\.(GetUser|GetId|GetCredentialsForIdentity)$/.test(target))return {decision:'allow_logged',reason:'cognito_read'};
    if((mode==='manual_login'||mode==='auto_login')&&/\.(InitiateAuth|RespondToAuthChallenge|ConfirmDevice|GetDevice|ListDevices|AssociateSoftwareToken|VerifySoftwareToken)$/.test(target))return {decision:'allow_logged',reason:'cognito_manual_sign_in'};
    return {decision:'block',reason:`cognito_${target||'unknown'}`};
  }
  if(/(^|\.)posthog\.com$/.test(host)&&/^\/(flags|decide)\/?$/.test(path))return {decision:'allow_logged',reason:'feature_flag_read'};
  // A human completing sign-in may need an identity provider's form POSTs; app writes still never pass.
  if(!isAppHost(host)){
    if(mode==='manual_login')return {decision:'allow_logged',reason:'manual_sign_in_third_party'};
    // Unattended sign-in (academy-login.mjs): only the Cognito hosted UI may receive form POSTs.
    if(mode==='auto_login'&&/\.amazoncognito\.com$/.test(host))return {decision:'allow_logged',reason:'cognito_hosted_ui_sign_in'};
    return {decision:'block',reason:'third_party_non_get'};
  }
  // App hosts (app.hadrius.com, hadriusapi.com): only auth refresh, known read-only POSTs and an explicit
  // allowlist (future: fixture record IDs) pass. Every other non-GET is aborted AND fails the video.
  if(/\/oauth2\/token$/.test(path)&&/grant_type=refresh_token/.test(postData??''))return {decision:'allow_logged',reason:'oauth_token_refresh'};
  if((mode==='manual_login'||mode==='auto_login')&&m==='POST'&&SIGN_IN_LOOKUP_RE.test(path))return {decision:'allow_logged',reason:'sign_in_lookup'};
  // Fixture mode (fixtures.mjs): a predicate may return a reason string, e.g. 'fixture_create:risk' / 'fixture_id:<type>:<id>'.
  for(const e of allow||[]){const hit=allowMatch(e,{method:m,host,path,postData});if(hit)return {decision:'allow_logged',reason:typeof hit==='string'?hit:'allowlisted'};}
  if(ABORT_PATH_RE.test(path))return {decision:'abort',reason:'mutation_named_path'};
  if(m==='POST'&&TELEMETRY_PATH_RE.test(path))return {decision:'block',reason:'telemetry_blocked'};
  if(m!=='POST')return {decision:'abort',reason:'app_write_method'};
  if(/graphql/i.test(path)){const ops=graphqlOps(postData);if(!ops)return {decision:'abort',reason:'graphql_unparsable'};
    if(ops.some(q=>/^(mutation|subscription)\b/i.test(q)))return {decision:'abort',reason:'graphql_mutation'};
    return {decision:'allow_logged',reason:'graphql_query'};}
  if(KNOWN_READ_POSTS.some(re=>re.test(path)))return {decision:'allow_logged',reason:'known_read_only_post'};
  if(READ_PATH_RE.test(path))return {decision:'abort',reason:'unverified_read_named_post'};
  return {decision:'abort',reason:'unclassified_app_post'};
}

/** Network-layer guard, separate so a later fixture lifecycle can pass an allowlist keyed to its own record IDs.
 *  createRequestGuard({allow, requests, hostCounts}) -> {attach(ctx, mode, phase), failure(), requests, hostCounts}.
 *  allow entries: {method?, host?, path | pathRe} or (desc)=>boolean, matched only for app hosts.
 *  Every non-GET/HEAD is logged as {method, host, path, decision, reason}; an 'abort' decision aborts the request
 *  AND records the first failure, which fails the video. In tolerant mode (set once a rehearsed form step has run)
 *  an abort is still aborted and logged, but counted in tolerated() instead of failing the video: the replay then
 *  stops gracefully, keeping the slides captured so far. */
export function createRequestGuard({allow=[],requests=[],hostCounts={}}={}){
  let fail=null,step=null,tolerant=false,tolerated=0;
  const decide=(desc,mode='recapture',phase=mode)=>{
    const method=String(desc.method||'GET').toUpperCase();let host='',path='';try{const u=new URL(desc.url);host=u.hostname;path=u.pathname;}catch{}
    if(method==='GET'||method==='HEAD'){hostCounts[host]=(hostCounts[host]??0)+1;return {decision:'allow',reason:'read_method'};}
    const c=classifyRequest(desc,{mode,allow});
    let op=null;try{const b=JSON.parse(desc.postData??'');op=(Array.isArray(b)?b:[b]).map(x=>x?.operationName??null);}catch{}
    const tol=c.decision==='abort'&&tolerant;
    requests.push({at:new Date().toISOString(),phase,mode,step,method,host,path,url:String(desc.url).split('?')[0],decision:c.decision,reason:c.reason,operationName:op,...(tol?{tolerated:true}:{})});
    if(tol)tolerated++;
    else if(c.decision==='abort'&&!fail)fail=`network_guard: ${method} ${host}${path} (${c.reason})`;
    return c;};
  return {requests,hostCounts,decide,failure:()=>fail,setStep:(i)=>{step=i??null;},setTolerant:(v)=>{tolerant=!!v;},tolerated:()=>tolerated,
    attach:async(ctx,mode='recapture',phase=mode)=>{
      // WebSocket frames bypass ctx.route: refuse every socket (the app opens one only on the Telegram OAuth page).
      if(typeof ctx.routeWebSocket==='function')await ctx.routeWebSocket(/.*/,(ws)=>{let host='';try{host=new URL(ws.url()).hostname;}catch{}
        requests.push({at:new Date().toISOString(),phase,mode,step,method:'WEBSOCKET',host,path:'',url:String(ws.url()).split('?')[0],decision:'block',reason:'websocket_blocked'});
        Promise.resolve().then(()=>ws.close()).catch(()=>{});});
      return ctx.route('**/*',async(route)=>{const req=route.request();
      const c=decide({method:req.method(),url:req.url(),postData:req.postData(),headers:req.headers()},mode,phase);
      if(c.decision==='allow'||c.decision==='allow_logged')return route.continue();
      return route.abort('blockedbyclient');});}};
}

// ---------- sign-in / tenant ----------
export function signedInFromProbe({url,hasPassword,hasAppNav},base=APP_BASE){
  if(!url||!url.startsWith(base))return false;
  if(LOGIN_PATH_RE.test(new URL(url).pathname))return false;
  return !(hasPassword&&!hasAppNav);
}
export function companyIdOf(url){try{return new URL(url).searchParams.get('company_id');}catch{return null;}}
export function isProjectDetailHref(href,base=APP_BASE){try{const u=new URL(href);return u.origin===base&&/^\/marketing\/project\/\d+\/?$/.test(u.pathname);}catch{return false;}}

// ---------- target resolution ----------
/** candidates: [{role,tag,name,href,cssMatch,visible,bbox}] -> {status,method,index,candidate,matches,notes} */
export function resolveTarget(target,candidates,{requireHref=null,pageUrl=null}={}){
  const notes=[];const vis=candidates.map((c,i)=>({c,i})).filter(({c})=>c.visible!==false);
  const roleOk=({c})=>(!target.role||c.role===target.role)&&(!target.tag||c.tag===target.tag);
  const done=(method,list)=>{
    // Same-named controls while a modal is open: the one behind the modal could not have been clicked.
    if(list.length>1){const front=list.filter(x=>!x.c.hiddenBehindModal);if(front.length===1&&list.some(x=>x.c.hiddenBehindModal)){notes.push(`behind_modal_excluded:${list.length-1}`);list=front;}}
    if(list.length>1)return {status:'ambiguous',method,index:null,candidate:null,matches:list.map(x=>x.i),notes};
    const {c,i}=list[0];
    if(method==='role_name_normalized')notes.push(`name_changed: recorded=${JSON.stringify(target.name)} today=${JSON.stringify(c.name)}`);
    if(method==='css')notes.push(`css_fallback: today name=${JSON.stringify(c.name)}`);
    if(requireHref&&!requireHref(c.href))return {status:'not_navigation',method,index:i,candidate:c,matches:[i],notes};
    return {status:'resolved',method,index:i,candidate:c,matches:[i],notes};
  };
  if(closedCounterTarget(target,pageUrl)){
    const scoped=vis.filter(x=>roleOk(x)&&isClosedCounterEvidence(x.c));
    if(scoped.length)return done('status_counter',scoped);
    return {status:'missing',method:'status_counter',index:null,candidate:null,matches:[],notes:['closed_counter_scope_or_badge_unverified']};
  }
  if(target.name){
    const exact=vis.filter(x=>roleOk(x)&&clean(x.c.name)===clean(target.name));if(exact.length)return done('role_name',exact);
    const norm=vis.filter(x=>roleOk(x)&&normalizeName(x.c.name)===normalizeName(target.name));if(norm.length)return done('role_name_normalized',norm);
    // Same visible name, different markup (e.g. recorded role=button on an <a>, today a link): the viewer sees the same
    // control. Only a unique exact-name match counts, and it is reported; the mutation guard still checks today's role.
    const anyRole=vis.filter(x=>clean(x.c.name)===clean(target.name));
    if(anyRole.length===1){notes.push(`role_changed: recorded=${target.role??'-'}/${target.tag??'-'} today=${anyRole[0].c.role??'-'}/${anyRole[0].c.tag??'-'}`);return done('name_any_role',anyRole);}
  }
  // Form fields: the recorder names an unlabelled field by its placeholder; today it may carry a <label>.
  if(target.placeholder){const ph=vis.filter(x=>roleOk(x)&&x.c.placeholder&&clean(x.c.placeholder)===clean(target.placeholder));if(ph.length)return done('role_placeholder',ph);}
  const css=vis.filter(x=>x.c.cssMatch&&roleOk(x));if(css.length)return done('css',css);
  return {status:'missing',method:null,index:null,candidate:null,matches:[],notes};
}
export function rectDelta(a,b){if(!a||!b)return null;const d={dx:b.x-a.x,dy:b.y-a.y,dw:b.w-a.w,dh:b.h-a.h};d.max=Math.max(...Object.values(d).map(Math.abs));return d;}


// ---------- mutation guard (recorded actions) ----------
// A recorded click/press/type is replayed ONLY when it cannot change data. Anything matching these words
// (in the recorded name/text or today's accessible name), any typing, upload, form submit, toggle/selection
// control, unknown custom action or non-navigation key press is NOT performed: the replay stops there.
export const MUTATING_WORDS=Object.freeze(['save','submit','create','add','new','delete','remove','archive','unarchive','restore',
  'activate','deactivate','enable','disable','sandbox','run','rerun','send','resend','approve','reject','decline','accept','assign','unassign',
  'reassign','publish','unpublish','upload','import','export','download','confirm','cancel','withdraw','discard','resolve','reopen','complete',
  'finish','mark','invite','revoke','grant','request','generate','sync','duplicate','move','rename','edit','update','apply','reset','retry',
  'start','stop','pause','resume','schedule','pay','transfer','connect','disconnect','link','unlink','sign out','log out','logout','signout',
  'escalate','dismiss','snooze','acknowledge','attest','certify','sign','close task','cancel task','upgrade','downgrade','clone','merge',
  'trigger','launch','deploy','share','post','reply','comment','flag as','lock','unlock']);
const MUTATING_RE=new RegExp(String.raw`(^|[^a-z0-9])(${MUTATING_WORDS.map(w=>w.replace(/ /g,String.raw`\s+`)).join('|')})($|[^a-z0-9])`,'i');
// Roles whose click changes a value by itself (toggles/selections may auto-save).
export const MUTATING_ROLES=Object.freeze(['checkbox','switch','radio','menuitemcheckbox','menuitemradio','option','slider','spinbutton','textbox','searchbox']);
// Keys that only move focus/scroll or dismiss. Everything else (Enter, Space, letters) may submit or edit.
const SAFE_KEYS=/^(Escape|Esc|Tab|Shift\+Tab|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|PageUp|PageDown|Home|End)$/;
// "Actions for <entity>" style menu openers: only the head names the action; the entity name is data.
const MENU_OPENER_RE=/^\s*((?:more\s+|row\s+)?(?:actions?|options|menu|open menu|more))\s+for\s+.+$/i;
// The test tenants' own names ("Hadrius Sandbox LLC", "Hadrius Academy ...") are data, not an action: "sandbox"
// stays a guarded word for real controls ("Activate sandbox"), but not inside a tenant/entity name.
const TENANT_NAME_RE=new RegExp(String.raw`\b(${Object.values(TENANTS).map(t=>t.name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&').replace(/\s+/g,String.raw`\s+`)).join('|')})\b`,'gi');
const actionHead=(name)=>{const s=clean(name);if(!s)return '';const m=MENU_OPENER_RE.exec(s);return (m?m[1]:s).replace(TENANT_NAME_RE,' ');};
export function mutatingWord(name){const hit=MUTATING_RE.exec(actionHead(name));return hit?hit[2].toLowerCase().replace(/\s+/g,' '):null;}
/** Every guarded word in a name (mutatingWord returns only the first). */
export function mutatingWords(name){const head=actionHead(name),out=[];const re=new RegExp(MUTATING_RE.source,'gi');let m;
  while((m=re.exec(head))){out.push(m[2].toLowerCase().replace(/\s+/g,' '));re.lastIndex=m.index+m[1].length+m[2].length;}return out;}
/** step: recorded script step; today: resolved candidate from today's DOM (or null).
 *  -> {mutating:boolean, reason, word?}. Conservative: unknown => mutating. */
export function classifyStepMutation(step,today=null){
  const a=String(step?.action||'');const t=step?.target||{};
  if(a==='navigate')return {mutating:false,reason:'navigate_get'};
  if(a==='view')return {mutating:false,reason:'view_only'};
  if(a==='type')return {mutating:true,reason:'typing_into_input'};
  if(a==='upload')return {mutating:true,reason:'file_upload'};
  if(a==='press'){const k=String(step.key??step.value??'');return SAFE_KEYS.test(k)?{mutating:false,reason:'navigation_key'}:{mutating:true,reason:`key_press:${k||'unknown'}`};}
  if(a!=='click'&&a!=='hover')return {mutating:true,reason:`unknown_action:${a||'none'}`};
  for(const [field,val] of [['name',t.name],['text',t.text],['ariaLabel',t.ariaLabel],['todayName',today?.name],['todayAriaLabel',today?.ariaLabel]]){
    const w=mutatingWord(val);if(w)return {mutating:a==='click',reason:`${field}_matches:${w}`,word:w,hoverOnly:a==='hover'};}
  if(a==='hover')return {mutating:false,reason:'hover'};
  const role=today?.role??t.role;if(role&&MUTATING_ROLES.includes(role))return {mutating:true,reason:`control_role:${role}`};
  if(['input','textarea','select'].includes(today?.tag??t.tag))return {mutating:true,reason:`form_control:${today?.tag??t.tag}`};
  if(today?.submits)return {mutating:true,reason:'form_submit'};
  if(today?.fileInput)return {mutating:true,reason:'file_upload'};
  if(!t.name&&!t.text&&!today?.name)return {mutating:true,reason:'unnamed_target'};
  return {mutating:false,reason:'read_only_click'};
}
// ---------- rehearsal (opt-in): walk through a form up to, never including, the step that saves ----------
// The click guard stops at the first step whose name merely sounds like a change; most of those only open or fill a
// form ("Create provider" link, "+ New document", typing a search). With rehearse:true those steps are performed so
// the following slides can be captured. Safety does not rest on the name check: every app write is still aborted at
// the network layer (strict allowlist above), and once a rehearsal has run an aborted write stops the replay
// gracefully instead of failing the video. Never rehearsed: saves/submits (form submit buttons, buttons inside a form
// or dialog), switches/sliders, uploads, Enter, unnamed targets, and any name with a word outside REHEARSE_WORDS.
// 'assign'/'rename' outside a form/dialog open a picker or inline field ("Assign disclosures", "Rename"); the Assign
// inside the dialog is the save and stays a stop (inForm/inDialog rule below).
export const REHEARSE_WORDS=Object.freeze(['add','new','create','edit','assign','rename']);
const REHEARSE_ROLES=Object.freeze(['option','checkbox','radio']);
const TYPE_ROLES=Object.freeze(['textbox','searchbox','combobox']);
// Pages verified to keep everything local until an explicit save (each entry cites a guarded live probe: every
// non-GET aborted and logged, the editor driven, then idle, and the library checked). On these pages every step is
// walked through except the save buttons, uploads and destructive names; the network guard still aborts any write,
// which stops the replay gracefully, so a page that later starts autosaving loses slides, never writes.
export const DRAFT_ONLY_PAGES=Object.freeze([
  {key:'template_editor_new',path:/^\/account\/settings\/templates\/new\/?$/,saves:/(^|[^a-z])(publish|save|delete|remove|discard|upload)([^a-z]|$)/i,
   evidence:'probe 2026-11-09 (Academy 1150, owner): /account/settings/templates/new?title=...&type=DISCLOSURE; Add question + typing + 20 s idle sent 0 Hadrius writes; header shows Draft + "Save as draft" + "Publish"; library unchanged after leaving'},
]);
// Buttons verified to only open the next page although they sit in a dialog (where a same-named button is usually the
// save). Same evidence standard as DRAFT_ONLY_PAGES.
export const VERIFIED_DIALOG_OPENERS=Object.freeze([
  {key:'new_template_dialog',path:/^\/(account\/settings\/)?templates\/?$/,name:/^create template$/i,
   evidence:'probe 2026-11-09: "Create a new template" dialog > Create template navigated to /account/settings/templates/new?title=... with 0 Hadrius writes'},
]);
const pagePathOf=(u)=>{try{return new URL(u).pathname;}catch{return null;}};
export function draftPageFor(pageUrl){const p=pagePathOf(pageUrl);return p?DRAFT_ONLY_PAGES.find(d=>d.path.test(p))??null:null;}
export function unnamedCssTargetOk(step,res,delta,pageUrl){
  const t=step?.target??{};if(!draftPageFor(pageUrl))return false;
  if([t.name,t.text,t.ariaLabel,t.placeholder].some(v=>String(v??'').trim()))return false;
  if(res?.method!=='css'||res.matches?.length!==1||!res.candidate)return false;
  if(t.role&&res.candidate.role!==t.role)return false;
  if(!delta||Math.abs(delta.dw)>4||Math.abs(delta.dh)>4||Math.abs(delta.dx)>24||Math.abs(delta.dy)>24)return false;
  return true;
}
/** step + today's element (resolved BY NAME) [+ the page it is on] -> {kind:'type'|'select'|'open'|'key', reason} | null */
export function rehearsalFor(step,today,{pageUrl=null}={}){
  if(!today)return null;
  // The caller judged the step mutating from the RECORDED step alone when today's element was found only by position
  // (e.g. a never-named click = unnamed_target). Today's name must not turn that back into 'not mutating' here (which
  // returned null and stopped the step): fall back to the step-only classification; every gate below still applies.
  const m0=classifyStepMutation(step,today),m=m0.mutating?m0:classifyStepMutation(step);
  if(!m.mutating)return null;
  const t=step?.target??{};
  const names=[t.name,t.text,t.ariaLabel,today.name,today.ariaLabel].filter(Boolean).map(String);
  const draft=draftPageFor(pageUrl);
  if(draft){
    if(today.fileInput||step.action==='upload'||names.some(n=>draft.saves.test(n)))return null;
    if(step.action==='type')return step.value==null?null:{kind:'type',reason:`draft_page:${draft.key}`};
    if(step.action==='press')return /^(Enter|NumpadEnter)$/.test(String(step.key??step.value??''))?null:{kind:'key',reason:`draft_page:${draft.key}`};
    if(step.action==='click')return {kind:'open',reason:`draft_page:${draft.key}`};
    return null;
  }
  const p=pagePathOf(pageUrl);
  const opener=p&&step.action==='click'?VERIFIED_DIALOG_OPENERS.find(o=>o.path.test(p)&&names.length&&names.every(n=>o.name.test(n.trim()))):null;
  if(opener&&!today.fileInput)return {kind:'open',reason:`verified_opener:${opener.key}`};
  if(today.fileInput||today.submits)return null;
  if(step.action==='type'){if(step.value==null||!TYPE_ROLES.includes(today.role))return null;
    if(['name','text','ariaLabel'].some(f=>mutatingWords(t[f]).length)||mutatingWords(today.name).length)return null; // e.g. a field named "Delete reason"
    return {kind:'type',reason:m.reason};}
  if(step.action!=='click')return null;
  const words=[t.name,t.text,t.ariaLabel,today.name,today.ariaLabel].flatMap(mutatingWords);
  if(words.some(w=>!REHEARSE_WORDS.includes(w)))return null;
  if(m.reason.startsWith('control_role:'))return REHEARSE_ROLES.includes(m.reason.slice(13))&&!words.length?{kind:'select',reason:m.reason}:null;
  if(!words.length)return null; // other guarded reasons (form_control, unnamed_target, ...) stay stops
  const link=today.role==='link'&&!!today.href;
  if(!link&&(today.inForm||today.inDialog))return null; // "Create provider" inside the form/dialog is the save
  return {kind:'open',reason:m.reason};
}
// ---------- fixture evidence (what a future job-owned test record must provide) ----------
/** Record references visible in a URL: numeric/uuid path segments named by the segment before them, *_id params. */
export function recordRefsFromUrl(url,source){const out=[];let u;try{u=new URL(url);}catch{return out;}
  const segs=u.pathname.split('/').filter(Boolean);
  segs.forEach((seg,i)=>{if(/^\d{2,}$/.test(seg)||/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg))out.push({kind:segs[i-1]??'record',id:seg,source});});
  for(const [k,v] of u.searchParams)if(/(^|_)id$/i.test(k)&&v)out.push({kind:k,id:v,source});return out;}
const MENU_ENTITY_RE=/^\s*(?:more\s+|row\s+)?(?:actions?|options|menu|open menu|more)\s+for\s+(.+)$/i;
/** -> {action, target:{name,role,tag,css,text}, recordedUrl, pageUrl, records:[{kind,id|name,source}]} */
export function fixtureEvidence(step,{pageUrl=null,today=null,prevStep=null}={}){
  const t=step?.target??{};const records=[];
  for(const [u,src] of [[step?.url,'recorded_url'],[pageUrl,'today_url'],[today?.href,'target_href']])if(u)for(const r of recordRefsFromUrl(u,src))
    if(!records.some(x=>x.kind===r.kind&&x.id===r.id))records.push(r);
  for(const [name,src] of [[t.name,'target_name'],[prevStep?.target?.name,'opened_from_menu']]){const m=MENU_ENTITY_RE.exec(name??'');if(m)records.push({kind:'named_entity',name:m[1].trim(),source:src});}
  if(today?.recordHint)records.push({kind:'dom_record',...today.recordHint,source:'dom'});
  return {action:step?.action??null,key:step?.key??null,typedValuePresent:step?.action==='type'?step.value!=null:undefined,
    target:{name:t.name??null,role:t.role??null,tag:t.tag??null,css:t.css??null,text:t.text??null,todayName:today?.name??null,todayHref:today?.href??null},
    recordedUrl:step?.url??null,pageUrl,records};
}
export function mutationPlan(script){const steps=script?.steps??[];return steps.map((s,i)=>{const m=classifyStepMutation(s);
  return {index:s.index,action:s.action,...m,...(m.mutating?{fixture:fixtureEvidence(s,{prevStep:steps[i-1]??null})}:{})};});}

// ---------- in-page helpers (strings evaluated by Playwright) ----------
const CANDIDATE_SEL='a,button,input,textarea,select,[role="slider"],[role="link"],[role="button"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[role="tab"],[role="option"],[role="checkbox"],[role="switch"],[role="radio"],[role="combobox"],[role="row"],tbody tr';
// Mirrors ai-record DOM_HELPERS_JS implicitRole/accessibleName (links/buttons/controls). The recorded CSS
// selector's matches are added so role-less targets (div/span/td) can still be resolved and compared.
const CANDIDATES_FN=`({sel, css}) => {
  const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const counterOf = (${statusCounterEvidence.toString()});
  const counterLabels = ${JSON.stringify(EXCEPTION_STATUS_LABELS)};
  const roleOf = (el) => { const r = el.getAttribute('role'); if (r) return r; const t = el.tagName.toLowerCase(); if (t === 'button') return 'button'; if (t === 'a' && el.href) return 'link';
    if (t === 'tr' && el.closest('tbody')) return 'row'; if (t === 'textarea') return 'textbox'; if (t === 'select') return 'combobox';
    if (t === 'input') { const ty = (el.type || 'text').toLowerCase(); if (['checkbox', 'radio'].includes(ty)) return ty; if (ty === 'submit' || ty === 'button') return 'button'; return 'textbox'; } return null; };
  const nameOf = (el) => { const a = el.getAttribute('aria-label'); if (a) return clean(a);
    if (/^(input|textarea|select)$/i.test(el.tagName)) { if (el.id) { const l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]'); if (l) return clean(l.textContent); }
      const w = el.closest('label'); if (w) return clean(w.textContent); if (el.placeholder) return clean(el.placeholder); }
    if (el.title) return clean(el.title); const t = clean(el.innerText || el.textContent); return t.length <= 80 ? t : t.slice(0, 80); };
  let cssList = []; try { cssList = Array.from(document.querySelectorAll(css)); } catch {}
  const cssSet = new Set(cssList); const all = Array.from(new Set([...document.querySelectorAll(sel), ...cssList]));
  window.__driftCandidates = all;
  return all.map((el, i) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); const t = el.tagName.toLowerCase(); const form = el.closest('form');
    const ty = (el.getAttribute('type') || '').toLowerCase();
    const submits = (t === 'button' && (ty === 'submit' || (!ty && !!form))) || (t === 'input' && ty === 'submit');
    return { i, tag: t, role: roleOf(el), name: nameOf(el), ariaLabel: el.getAttribute('aria-label') || null, placeholder: el.getAttribute('placeholder') || null, href: el.href || null, cssMatch: cssSet.has(el),
      recordHint: (() => { const holder = el.closest('[data-id],[data-row-key],[data-record-id],tr,[role="row"],[role="menu"]');
        if (!holder) return null; const id = holder.getAttribute('data-id') || holder.getAttribute('data-row-key') || holder.getAttribute('data-record-id');
        const label = holder.getAttribute('role') === 'menu' ? null : clean(holder.innerText || '').slice(0, 80); return id || label ? { id: id || null, label: label || null } : null; })(),
      submits, inForm: !!form, inDialog: !!el.closest('[role="dialog"],[role="alertdialog"],[aria-modal="true"],dialog'),
      // An open modal (Radix hideOthers / native showModal) marks everything behind it aria-hidden or inert.
      hiddenBehindModal: !!el.closest('[aria-hidden="true"],[inert]') && !!document.querySelector('[role="dialog"][data-state="open"],[role="alertdialog"][data-state="open"],[aria-modal="true"],dialog[open]'),
      fileInput: (t === 'input' && ty === 'file') || !!el.querySelector?.('input[type="file"]'),
      statusCounter: counterOf(el, counterLabels),
      visible: r.width > 3 && r.height > 3 && cs.visibility !== 'hidden' && cs.display !== 'none' && r.right > 0 && r.left < innerWidth,
      bbox: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } }; });
}`;
const DYNAMIC_FN=`(sources) => {
  const res = Object.entries(sources).map(([k, s]) => [k, new RegExp(s, 'i')]); const out = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) { const text = (n.textContent || '').replace(/\\s+/g, ' ').trim(); if (!text || text.length > 200) continue;
    const hit = res.find(([, re]) => re.test(text)); if (!hit) continue;
    const range = document.createRange(); range.selectNodeContents(n); const r = range.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
    out.push({ x: Math.max(0, Math.floor(r.x) - 4), y: Math.max(0, Math.floor(r.y) - 3), w: Math.ceil(r.width) + 8, h: Math.ceil(r.height) + 6, text, kind: hit[0] }); }
  return out;
}`;
// Data areas (compare.mjs dataRects): table body rows, record cards/rows (data-id & co, draggable cards, record links
// with a numeric id), list/table bodies (extended by up to 3 average rows so removed rows' space counts as data) and
// count/pagination text ("Showing 1 to 2 of 2 results", badges). Navigation/sidebar/header are never data, except
// bare number badges. Changes inside these areas are DATA differences in a shared tenant, not UI changes.
export const DATA_FN=`() => { const out = []; const vis = (r) => r.width > 4 && r.height > 4 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
  const chrome = (el) => !!el.closest('nav,aside,header,[role="navigation"],[role="banner"]');
  const add = (r, kind, extra) => { if (!vis(r)) return; const x = Math.max(0, Math.floor(r.x)), y = Math.max(0, Math.floor(r.y)); out.push({ x, y, w: Math.ceil(Math.min(innerWidth, r.right)) - x, h: Math.ceil(Math.min(innerHeight, r.bottom)) - y, kind, ...(extra || {}) }); };
  const rows = Array.from(document.querySelectorAll('tbody tr, [role="row"]')).filter(el => !chrome(el) && !el.querySelector('th,[role="columnheader"]'));
  rows.forEach(el => add(el.getBoundingClientRect(), 'row'));
  const small = (r) => r.width * r.height <= 0.25 * innerWidth * innerHeight; // a record card, not a page wrapper
  document.querySelectorAll('[data-id],[data-row-key],[data-record-id],[draggable="true"]').forEach(el => { const r = el.getBoundingClientRect(); if (!chrome(el) && small(r)) add(r, 'record'); });
  document.querySelectorAll('a[href]').forEach(el => { if (chrome(el)) return; let p; try { p = new URL(el.href).pathname; } catch { return; } if (!/\\/\\d+(\\/|$)/.test(p)) return; const r = el.getBoundingClientRect(); if (r.height >= 40 && small(r)) add(r, 'record'); });
  document.querySelectorAll('tbody, [role="rowgroup"], [role="list"], main ul, main ol').forEach(el => { if (chrome(el) || !el.children.length) return; const r = el.getBoundingClientRect();
    const kids = Array.from(el.children).map(c => c.getBoundingClientRect().height).filter(h => h > 4); const avg = kids.length ? kids.reduce((a, b) => a + b, 0) / kids.length : 0;
    const ext = Math.min(3 * avg, 240); add({ x: r.x, y: r.y, left: r.left, top: r.top, right: r.right, bottom: r.bottom + ext, width: r.width, height: r.height + ext }, 'list'); });
  const COUNT = /^(showing\\s+)?\\d[\\d,]*(\\s*(-|–|to)\\s*\\d[\\d,]*)?\\s+(of\\b|results?|items?|records?|projects?|documents?|employees?|accounts?|flags?|alerts?|rows?|entries)/i, BADGE = /^\\(?\\d{1,4}\\+?\\)?$/;
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) { const t = (n.textContent || '').replace(/\\s+/g, ' ').trim(); if (!t || t.length > 60) continue;
    const badge = BADGE.test(t); if (!badge && !COUNT.test(t)) continue; if (!badge && n.parentElement && chrome(n.parentElement)) continue;
    const range = document.createRange(); range.selectNodeContents(n); const b = range.getBoundingClientRect(); if (!vis(b)) continue;
    out.push({ x: Math.max(0, Math.floor(b.x) - 4), y: Math.max(0, Math.floor(b.y) - 3), w: Math.ceil(b.width) + 8, h: Math.ceil(b.height) + 6, kind: 'count', text: t }); }
  return out.slice(0, 600); }`;
// Diagnostic only: visible text that looks like a project ID label (e.g. "ID: PRJ-XXXX").
const ID_TEXT_FN=`() => { const out = []; const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) { const t = (n.textContent || '').replace(/\\s+/g, ' ').trim(); if (!/\\bID\\b|PRJ-/.test(t) || t.length > 80) continue;
    const r = document.createRange(); r.selectNodeContents(n); const b = r.getBoundingClientRect(); if (b.width < 1) continue;
    out.push({ text: t, x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height), inViewport: b.top < innerHeight && b.bottom > 0 }); }
  return out; }`;
// True when the main area shows a visible loading indicator ("Loading...", aria-busy, spinner role) and no headings.
const LOADING_FN=`() => { const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 2 && r.height > 2 && r.left > 240 && r.top < innerHeight; };
  const texts = Array.from(document.querySelectorAll('body *')).filter(el => el.children.length === 0 && /^\\s*Loading\\.{0,3}\\s*$/i.test(el.textContent || '') && vis(el));
  const busy = Array.from(document.querySelectorAll('[aria-busy="true"],[role="progressbar"]')).filter(vis);
  return texts.length + busy.length > 0 && !Array.from(document.querySelectorAll('main h1, main h2, h1')).some(vis); }`;
// M7 ext D, live reach evidence: the app's navigation links (nav/aside/menubar) -> is the step's page still in the menu?
// Read-only. Additive step fields only (httpStatus, finalUrl, redirected, navEntry, navLabel); classic consumers
// (compare.mjs, classify.mjs, weekly.mjs job steps) never read them.
export const NAV_FN=`() => { const out = []; const seen = new Set();
  document.querySelectorAll('nav a[href], aside a[href], [role="navigation"] a[href], [role="menubar"] a[href]').forEach(el => { let p = null; try { p = new URL(el.href).pathname; } catch {} if (!p) return;
    p = p.replace(/\\/+$/, '') || '/'; const name = (el.getAttribute('aria-label') || el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
    const k = p + '|' + name; if (seen.has(k)) return; seen.add(k); out.push({ path: p, name }); });
  return out.slice(0, 400); }`;
/** links (NAV_FN) + recorded step -> {navEntry:'present'|'missing'|null, navLabel}. null = no app menu to judge by (<3 links). */
export function navEntryFor(links,step){
  if(!Array.isArray(links)||links.length<3)return {navEntry:null,navLabel:null};
  const raw=pathOf(step?.url)??(typeof step?.url==='string'?step.url.split(/[?#]/)[0]:null);if(!raw)return {navEntry:null,navLabel:null};
  const route=raw.replace(/\/+$/,'')||'/';
  const exact=links.find(l=>l?.path===route);
  const prefix=links.filter(l=>typeof l?.path==='string'&&l.path!=='/'&&route.startsWith(l.path+'/')).sort((a,b)=>b.path.length-a.path.length)[0];
  const named=step?.target?.name?links.find(l=>clean(l?.name)===clean(step.target.name)):null;
  const m=exact??prefix??named??null;
  return m?{navEntry:'present',navLabel:m.name||m.path}:{navEntry:'missing',navLabel:null};
}
// M7 ext D (Motion flowEvidence mode only): an open modal dialog after a click, with its title.
export const DIALOG_FN=`() => { const d = document.querySelector('[role="dialog"][data-state="open"],[role="alertdialog"][data-state="open"],[aria-modal="true"],dialog[open]');
  if (!d) return { __driftDialog: true, open: false };
  const h = d.querySelector('h1,h2,h3,[id$="title"]'); return { __driftDialog: true, open: true, title: ((h && h.textContent) || d.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 120) }; }`;

// tenantName (from tenants.mjs) is passed in; `academy` is kept for the Academy checks and older fakes.
const PROBE_FN=`(tenantName) => ({ url: location.href, hasPassword: !!document.querySelector('input[type="password"]'),
  hasAppNav: !!document.querySelector('a[href*="/overview"], a[href*="/settings"], nav a[href*="/people"]'),
  academy: /Hadrius Academy/.test(document.body ? document.body.innerText : ''),
  tenantNameVisible: !!tenantName && (document.body ? document.body.innerText : '').toLowerCase().includes(String(tenantName).toLowerCase()), title: document.title,
  lastCompanyId: (() => { try { return localStorage.getItem('lastCompanyId'); } catch (e) { return null; } })() })`;
const probeExpr=(tenant)=>`(${PROBE_FN})(${JSON.stringify(getTenant(tenant).name)})`;
/** The tenant's display name is visible on the page (Academy: the legacy `academy` probe field). */
export const tenantNameVisible=(p,tenant='academy')=>{const t=getTenant(tenant);return t.key==='academy'?!!(p?.academy||p?.tenantNameVisible):!!p?.tenantNameVisible;};

// "What's new" announcement pop-ups are never part of a walkthrough: treat every one as already dismissed, exactly
// as the app does for a user who closed it (component_announcement_modal.tsx: localStorage
// `hadrius:announcement-modal:<id>:dismissed` === "true"). Applied to every capture context, all sessions.
export function suppressAnnouncementsInit(){try{const re=/^hadrius:announcement-modal:[^:]+:dismissed$/;const orig=Storage.prototype.getItem;
  Storage.prototype.getItem=function(k){return re.test(String(k))?'true':orig.call(this,k);};}catch(e){/* no storage */}}

// ---------- browser run ----------
export const SESSION_MODES=Object.freeze(['automation','owner']);
export function preflight({profileDir,bridgeStatus,psOutput,owner=false}){
  if(owner)return !bridgeStatus||bridgeStatus.running!==false?['bridge_not_idle']:[];
  const problems=[];
  if(!/^\.browser-profile-(ai-\d+|drift|drift-sandbox)$/.test(basename(profileDir)))problems.push('profile_not_ai_slot');
  if(!existsSync(profileDir))problems.push('profile_missing');
  if(existsSync(join(profileDir,'SingletonLock')))problems.push('profile_locked');
  if(!bridgeStatus||bridgeStatus.running!==false)problems.push('bridge_not_idle');
  // Only a browser launched on this profile counts (our own CLI argv also contains the path).
  if((psOutput??'').split('\n').some(l=>l.includes(`--user-data-dir=${profileDir}`)))problems.push('profile_in_use');
  return problems;
}
const withTimeout=(p,ms,label)=>{let t;return Promise.race([p.finally(()=>clearTimeout(t)),new Promise((_,rej)=>{t=setTimeout(()=>rej(new Error(`timeout:${label}`)),ms);})]);};

// The live session must be exactly what academy-login verified; an AI-slot profile keeps the legacy
// manual-sign-in path (a human signs in in a visible window; nothing is ever typed by this module).
export const isDriftProfile=(dir)=>!!tenantForProfile(dir);
/** Resolve the run's tenant + check the profile belongs to it (a tenant's dedicated profile is never used for another). */
export function resolveRunTenant({script=null,tenant=null,profileDir=null,expectedCompany=null}={}){
  let key=tenant;
  if(!key&&expectedCompany!=null){const t=Object.values(TENANTS).find(x=>String(x.companyId)===String(expectedCompany));if(!t)return {ok:false,problem:`company_${expectedCompany}_not_registered`};key=t.key;}
  if(!key&&profileDir&&tenantForProfile(profileDir))key=tenantForProfile(profileDir).key;
  if(!key&&script){const d=detectScriptTenant(script);if(d.status==='ok')key=d.tenant;}
  key=key??'academy';let t;try{t=getTenant(key);}catch(e){return {ok:false,problem:e.message};}
  const pt=profileDir?tenantForProfile(profileDir):null;if(pt&&pt.key!==t.key)return {ok:false,tenant:t,problem:`profile_belongs_to_${pt.key}`};
  if(expectedCompany!=null&&String(expectedCompany)!==String(t.companyId))return {ok:false,tenant:t,problem:`company_${expectedCompany}_is_not_tenant_${t.key}`};
  return {ok:true,tenant:t};
}
const urlKey=(u)=>{try{const x=new URL(u);return x.pathname+x.search;}catch{return null;}};
const pathOf=(u)=>{try{return new URL(u).pathname;}catch{return null;}};

export async function captureRun({scriptPath,profileDir=null,outDir,base=APP_BASE,tenant=null,expectedCompany=null,log=console.log,
  recordingsDir=null, // out/_recordings/<recording.id>: lets an ambiguous target be matched against the recorded frame
  ensureSession=null,chromium:chromiumOverride=null,limits=LIMITS,networkAllow=[],fixture=null,
  // 'automation' (default): the tenant's dedicated automation account/profile. 'owner': the operator's own Hadrius
  // sign-in borrowed from their running Chrome (owner-session.mjs) so the replay sees the same records as the
  // original recording; non-persistent context, short-lived tokens only, never used for fixtures.
  session:sessionMode='automation',borrowSession=null,
  rehearse=false, // walk through forms up to (never including) the saving step; see rehearsalFor()
  // M7 ext D, Motion scripts only (weekly.mjs, behind KBS_DRIFT_MOTION=1 + KBS_STUDIO_V2=1): after a click that lands on
  // an unexpected page/dialog, screenshot it and follow the ONE read-only link that continues to the next recorded page.
  flowEvidence=false}){
  const script=JSON.parse(readFileSync(scriptPath,'utf8'));
  if(existsSync(outDir))throw new Error('output_exists');
  mkdirSync(outDir,{mode:0o700});
  // Tenant: explicit, else from expectedCompany / the dedicated profile / the script's company_id; Academy by default.
  if(!SESSION_MODES.includes(sessionMode))throw new Error(`unknown_session_mode:${sessionMode}`);
  const owner=sessionMode==='owner';if(owner&&profileDir&&tenantForProfile(profileDir))profileDir=null; // owner runs never use an automation profile
  const rt=resolveRunTenant({script,tenant,profileDir,expectedCompany});const T=rt.tenant??null;
  profileDir=owner?null:profileDir??(T?tenantProfileDir(T.key,REPO):DEFAULT_PROFILE);expectedCompany=String(T?.companyId??expectedCompany??'');
  ensureSession=ensureSession??(T?.key==='academy'?ensureAcademySession:(o)=>ensureTenantSession({tenant:T?.key,...o}));
  const plan=mutationPlan(script);
  const geometry=recordedGeometry(script,{frameSize:recordingsDir?(f)=>pngFrameSize(join(recordingsDir,f)):null});
  const run={schema:2,script:script.name,scriptPath,recordingId:script.recording?.id??null,profile:owner?'owner':profileDir,sessionMode,startedAt:new Date().toISOString(),
    viewport:geometry.viewport,deviceScaleFactor:geometry.deviceScaleFactor,geometry:{source:geometry.source,reason:geometry.reason},
    ...(T&&T.key!=='academy'?{tenantKey:T.key,expectedCompany}:{}),
    session:null,signedIn:null,manualSignIn:false,tenantVerified:false,status:'running',findings:[],mutationPlan:plan,mutationStop:null,steps:[],aborted:null,
    ...(rehearse?{rehearsal:{enabled:true,performed:[],writeBlocked:null,resumedAt:[]}}:{})};
  // Fixture mode (fixtures.mjs session): its predicate admits only this run's fixture ids / own create requests.
  const net=createRequestGuard({allow:fixture?[...networkAllow,fixture.allow]:networkAllow});const {requests,hostCounts}=net;let abortReason=null;
  if(fixture)run.fixture={runId:fixture.runId,label:fixture.label,journal:fixture.journal.file,status:'pending'};
  const save=()=>{writeFileSync(join(outDir,'run.json'),JSON.stringify(run,null,2)+'\n');writeFileSync(join(outDir,'requests.json'),JSON.stringify({nonGet:requests,getCountsByHost:hostCounts},null,2)+'\n');};
  save();
  if(!rt.ok){run.status='tenant_mismatch';run.findings.push({kind:'tenant',problem:rt.problem});save();return run;}
  // Fixture records are owned by the automation account (no other followers); never create them as the operator.
  if(owner&&fixture){run.status='session_failed';run.findings.push({kind:'session',status:'fixtures_require_automation_account'});save();return run;}
  if(fixture?.tenant&&fixture.tenant!==T.key){run.status='tenant_mismatch';run.findings.push({kind:'tenant',problem:`fixture_tenant_${fixture.tenant}_not_${T.key}`});save();return run;}
  // The script itself must name no company other than the run's tenant (unknown = allowed, checked via session below).
  {const d=detectScriptTenant(script);if(d.status==='conflict'||(d.companyIds.length&&!d.companyIds.includes(expectedCompany))){
    run.status='tenant_mismatch';run.findings.push({kind:'tenant',problem:'script_company_not_run_tenant',companyIds:d.companyIds,expectedCompany});save();return run;}}
  // Preflight (bridge idle, profile unused) is re-checked here, immediately before any launch.
  let bridgeStatus=null;try{bridgeStatus=await (await fetch('http://127.0.0.1:8787/render/status',{signal:AbortSignal.timeout(5000)})).json();}catch{}
  const psOutput=execFileSync('ps',['-axww','-o','pid,command'],{encoding:'utf8'});
  const problems=preflight({profileDir,bridgeStatus,psOutput,owner});
  if(problems.length){run.status='preflight_failed';run.findings.push({kind:'preflight',problems});save();return run;}
  const {chromium}=chromiumOverride?{chromium:chromiumOverride}:await import('playwright');
  const ctxOpts={viewport:geometry.viewport,deviceScaleFactor:geometry.deviceScaleFactor,acceptDownloads:false,serviceWorkers:'block'};
  // Owner session: borrowed once per video (fresh short-lived tokens), carried only in memory.
  let ownerSession=null,ownerMod=null;
  if(owner){ownerMod=await import('./owner-session.mjs');
    try{ownerSession=await (borrowSession??ownerMod.borrowOwnerSession)({tenant:T.key,chromium,log:(m)=>log(m)});}
    catch(e){run.session={status:e?.code||'owner_session_failed',detail:e?.detail??String(e?.message||e).slice(0,200)};run.status='session_failed';run.findings.push({kind:'session',status:run.session.status,detail:run.session.detail});save();return run;}
    run.session=JSON.parse(JSON.stringify(ownerSession)); // initScriptArg is non-enumerable: no token reaches run.json
  }
  const launch=async(headless=true)=>{const c=owner?await ownerMod.launchOwnerContext({chromium,session:ownerSession,ctxOpts,headless})
    :await chromium.launchPersistentContext(profileDir,{...ctxOpts,headless});if(typeof c.addInitScript==='function')await c.addInitScript(suppressAnnouncementsInit);return c;};
  const probe=async(page)=>{await page.waitForURL(u=>LOGIN_PATH_RE.test(u.pathname),{timeout:6000}).catch(()=>{});await page.waitForTimeout(1000);
    const p=await page.evaluate(probeExpr(T.key)).catch(()=>({url:page.url(),hasPassword:true,hasAppNav:false,academy:false}));return {...p,signedIn:signedInFromProbe(p,base)};};
  // Network layer: every non-GET/HEAD is logged; an app-host write that is not auth/read-only/allowlisted is
  // aborted before it leaves the browser and fails the video (net.failure()).
  const guard=async(ctx,mode='recapture',phase=mode)=>net.attach(ctx,mode,phase);
  const syncAbort=()=>{if(!abortReason&&net.failure())abortReason=net.failure();return abortReason;};
  // 0) Unattended sign-in of the dedicated drift profile (academy-login.mjs reads the Keychain itself).
  //    Its browser gets the same request guard (sign-in mode: Cognito auth passes, app writes never do).
  if(!owner&&isDriftProfile(profileDir)){
    const guarded={launchPersistentContext:async(dir,opts)=>{const ctx=await chromium.launchPersistentContext(dir,{...opts,serviceWorkers:'block'});await guard(ctx,'auto_login','session');return ctx;}};
    let res;try{res=await ensureSession({profileDir,chromium:guarded,onLog:(m)=>log(`[session] ${m}`)});}catch(e){res={status:'unexpected',detail:String(e?.message||e).slice(0,200)};}
    run.session={status:res?.status??'unexpected',companyIds:res?.companyIds??null,detail:res?.detail??null};
    if(syncAbort()){run.status='aborted';run.aborted=abortReason;save();return run;}
    if(!SESSION_OK.includes(run.session.status)){run.status='session_failed';run.findings.push({kind:'session',status:run.session.status,detail:run.session.detail});save();return run;}
  }

  // 1) Headless sign-in probe; 2) AI-slot profiles only: visible window for MANUAL sign-in (never typed by us).
  let ctx=await launch(true);
  try{await guard(ctx);const page=ctx.pages()[0]||await ctx.newPage();
    await page.goto(script.environment.startUrl,{waitUntil:'domcontentloaded',timeout:30000});const p=await probe(page);run.signedIn=p.signedIn;run.firstProbe={url:p.url,hasPassword:p.hasPassword,hasAppNav:p.hasAppNav};
  }finally{await ctx.close().catch(()=>{});}
  if(!run.signedIn&&!owner&&!isDriftProfile(profileDir)){
    ctx=await chromium.launchPersistentContext(profileDir,{...ctxOpts,headless:false});
    try{await guard(ctx,'manual_login');const page=ctx.pages()[0]||await ctx.newPage();page.on('dialog',d=>d.dismiss().catch(()=>{}));
      await page.goto(script.environment.startUrl,{waitUntil:'domcontentloaded',timeout:30000});
      log('WAITING FOR MANUAL HADRIUS SIGN-IN in the visible Chromium window');
      const start=Date.now();let stable=0;await page.waitForURL(u=>LOGIN_PATH_RE.test(u.pathname),{timeout:6000}).catch(()=>{});
      while(Date.now()-start<limits.manualLoginMs){const p=await page.evaluate(probeExpr(T.key)).catch(()=>({url:page.url(),hasPassword:true,hasAppNav:false}));
        if(signedInFromProbe(p,base)){if(++stable>=4){await page.waitForTimeout(1500);run.signedIn=true;run.manualSignIn=true;break;}}else stable=0;await page.waitForTimeout(1000);}
    }finally{await ctx.close().catch(()=>{});}
  }
  if(syncAbort()){run.status='aborted';run.aborted=abortReason;save();return run;}
  if(!run.signedIn){run.status='login_required';save();return run;}
  if(abortReason){run.status='aborted';run.aborted=abortReason;save();return run;}

  // 3) Headless read-only recapture with the mutation guard.
  ctx=await launch(true);
  const overall=setTimeout(()=>{abortReason=abortReason??'overall_timeout';ctx.close().catch(()=>{});},limits.totalMs);
  let page=null;
  try{await guard(ctx);if(fixture?.pageInit)await ctx.addInitScript(fixture.pageInit);page=ctx.pages()[0]||await ctx.newPage();await page.setViewportSize(geometry.viewport);
    // Ext D live reach evidence: the last main-document response (status/url/redirect), read-only.
    let docResp=null;
    page.on('response',(r)=>{try{const q=r.request();if(!q.isNavigationRequest()||(page.mainFrame&&q.frame()!==page.mainFrame()))return;docResp={status:r.status(),url:r.url(),redirected:!!q.redirectedFrom()};}catch{}});
    if(fixture)page.on('response',(r)=>{const q=r.request();if(['GET','HEAD','OPTIONS'].includes(q.method()))return;let u;try{u=new URL(q.url());}catch{return;}
      fixture.onResponse({method:q.method(),host:u.hostname,path:u.pathname,status:r.status(),json:()=>r.json()});});
    // "Leave page? Unsaved changes" (beforeunload) is accepted: leaving discards a rehearsed, never-saved form.
    // Every other dialog (confirm/alert/prompt, e.g. "Delete this?") is dismissed.
    page.on('dialog',d=>(d.type()==='beforeunload'?d.accept():d.dismiss()).catch(()=>{}));page.on('download',d=>d.cancel().catch(()=>{}));page.on('filechooser',()=>{});
    const checkAbort=()=>{if(syncAbort())throw new Error(`aborted: ${abortReason}`);};
    const settle=async()=>{await page.waitForLoadState('networkidle',{timeout:limits.idleMs}).catch(()=>{});await page.waitForTimeout(limits.settleMs);};
    const shoot=async(i,rec)=>{const name=`step-${String(i).padStart(2,'0')}-today.png`;await page.screenshot({path:join(outDir,name),timeout:10000});rec.screenshot=name;
      rec.dynamicRects=await page.evaluate(`(${DYNAMIC_FN})(${JSON.stringify(DYNAMIC_SOURCES)})`).catch(()=>[]);rec.todayUrl=page.url();
      // Recorded address the app now redirects to today's page (same page, new URL; classify.mjs then reports no route
      // change). Resolved with a read-only GET that follows the app's own redirects.
      if(rec.url&&pathOf(rec.url)!==pathOf(rec.todayUrl)){const go=(u)=>page.evaluate((x)=>fetch(x,{credentials:'include',redirect:'follow'}).then(r=>r.url).catch(()=>null),u).catch(()=>null);
        const [to,here]=await Promise.all([go(rec.url),go(rec.todayUrl)]);
        // Either side may be the old alias (see flowCheck below).
        if(to&&(pathOf(to)===pathOf(rec.todayUrl)||(here&&pathOf(to)===pathOf(here))))rec.recordedUrlRedirectsTo=here??to;
        else if(here&&pathOf(here)===pathOf(rec.url))rec.recordedUrlRedirectsTo=here;}
      rec.dataRects=await page.evaluate(`(${DATA_FN})()`).catch(()=>[]);rec.title=await page.title().catch(()=>null);
      rec.idText=await page.evaluate(`(${ID_TEXT_FN})()`).catch(()=>[]);
      // Grounding for the narration judge (classify.mjs): what is actually rendered as text right now.
      rec.visibleText=await page.evaluate(`(document.body?.innerText||'').replace(/\\n{2,}/g,'\\n').slice(0,20000)`).catch(()=>null);};
    // Ext D (flowEvidence, Motion only): the click landed on another page than the next recorded one, or opened a dialog
    // the recording's next step was not in. Keep today's screen (screenshot, address, title, dialog) and the links on it
    // (the dialog's when one is open) that lead to the next recorded page. Exactly one, and only a read-only link
    // (mutation guard + network guard), is followed; whether that reached the next page is recorded. Never anything else.
    const afterClickEvidence=async(rec,next)=>{
      const differs=run.findings.some(f=>f.step===rec.index&&f.kind==='click_destination_differs');
      const dlg=await page.evaluate(`(${DIALOG_FN})()`).catch(()=>null);
      const dialogOpen=!!(dlg&&typeof dlg==='object'&&!Array.isArray(dlg)&&dlg.open===true);
      const unexpectedDialog=dialogOpen&&pathOf(page.url())===pathOf(next.url)&&!!next.target&&next.target.inDialog!==true;
      if(!differs&&!unexpectedDialog)return;
      const shot=`step-${String(rec.index).padStart(2,'0')}-after.png`;
      await page.screenshot({path:join(outDir,shot),timeout:10000});
      const want=pathOf(next.url);
      const cands=await page.evaluate(`(${CANDIDATES_FN})(${JSON.stringify({sel:CANDIDATE_SEL,css:''})})`).catch(()=>[]);
      const bridges=(Array.isArray(cands)?cands:[]).filter(c=>c&&c.visible!==false&&c.href&&pathOf(c.href)===want&&!c.hiddenBehindModal&&(!dialogOpen||c.inDialog));
      const ev={url:page.url(),title:await page.title().catch(()=>null),dialog:dialogOpen?{title:String(dlg.title??'').slice(0,120)}:null,screenshot:shot,
        bridgeCount:bridges.length,bridge:null,reachedNext:false,
        visibleText:await page.evaluate(`(document.body?.innerText||'').replace(/\\n{2,}/g,'\\n').slice(0,4000)`).catch(()=>null)};
      rec.afterClick=ev;save();
      if(bridges.length!==1)return;
      const b=bridges[0],m=classifyStepMutation({action:'click',target:{name:b.name,role:b.role,tag:b.tag}},b);
      ev.bridge={name:b.name,role:b.role,href:b.href,bbox:b.bbox??null,mutating:m.mutating,reason:m.reason};
      if(m.mutating||b.role!=='link')return;
      const h=await page.evaluateHandle((i)=>window.__driftCandidates?.[i]??null,b.i);
      const before=page.url();await h.click({timeout:10000});ev.bridgeClicked=true;
      await page.waitForURL(u=>u.href!==before,{timeout:5000}).catch(()=>{});await settle();checkAbort();
      const still=await page.evaluate(`(${DIALOG_FN})()`).catch(()=>null);
      ev.afterBridgeUrl=page.url();ev.reachedNext=pathOf(page.url())===want&&!(still&&still.open===true);save();
    };
    let stopped=null,resumedFrom=null,readPrerequisite=null,closedFilterVerified=false;
    const failReadPrerequisite=(rec,reason)=>{
      readPrerequisite??={index:rec.index,expectedState:'CLOSED',reason};run.prerequisiteStop=readPrerequisite;
      rec.prerequisiteUnverified=true;rec.prerequisiteFailure=readPrerequisite;
      rec.readGuard={status:'prerequisite_unverified',performed:!!rec.clicked,reason};
      run.findings.push({step:rec.index,kind:'filter_prerequisite_unverified',detail:reason});
    };
    // Fixture mode: verify the tenant on the start page, then reconcile/sweep/setup BEFORE any slide is captured.
    if(fixture){net.setStep('prepare');await page.goto(script.environment.startUrl,{waitUntil:'domcontentloaded',timeout:30000});const p=await probe(page);
      if(!p.signedIn||companyIdOf(page.url())!==expectedCompany||!tenantNameVisible(p,T.key))throw new Error('aborted: fixture_tenant_check_failed');
      await settle();checkAbort();await fixture.prepare(page);checkAbort();run.fixture.prepared=true;}
    for(const step of script.steps){
      // Motion drawn slide (motion-script.mjs inert step): there is no interface to replay. Skipped BEFORE any network
      // step marker, navigation, target query, action or screenshot; kept at its original index as an explicit
      // "drawn, not checked" row. Ordinary capture:false actions are NOT drawn and still replay below.
      if(isDrawnStep(step)){run.steps.push(drawnRow(step));(run.coverage??={drawnNotChecked:[]}).drawnNotChecked.push(step.index);save();continue;}
      net.setStep(step.index);
      const rec={index:step.index,action:step.action,url:step.url,route:step.route??null,recordedMedia:step.media?.pre??null,mutation:plan.find(p=>p.index===step.index)??null,
        httpStatus:null,finalUrl:null,redirected:null,navEntry:null,navLabel:null};run.steps.push(rec);
      const toleratedBefore=net.tolerated();
      if(readPrerequisite){
        rec.prerequisiteUnverified=true;rec.prerequisiteFailure=readPrerequisite;
        if(step.action!=='navigate'){rec.readGuard={status:'blocked_by_prerequisite',performed:false,reason:readPrerequisite.reason};save();continue;}
      }
      if(resumedFrom!==null&&stopped===null){rec.prerequisiteUnverified=true;rec.resumedAfterStop=resumedFrom;}
      if(stopped!==null&&step.action!=='navigate'){const prev=script.steps.find(s=>s.index===step.index-1);
        rec.mutationGuard={status:'needs_fixture',performed:false,reason:`replay stopped at data-changing step ${stopped}`,ownMutation:rec.mutation,fixture:fixtureEvidence(step,{prevStep:prev})};save();continue;}
      try{await withTimeout((async()=>{
        checkAbort();
        // Before a stop, a non-navigate step whose route differs is reached by direct GET navigation (recorded url).
        let gotoResp=null,gotoTo=null;
        if(step.action==='navigate'||urlKey(page.url())!==step.route){
          const to=step.action==='navigate'?step.value||step.url:step.url;
          if(rec.index>0&&step.action!=='navigate')rec.reachedByDirectNavigation=true;
          gotoTo=to;gotoResp=await page.goto(to,{waitUntil:'domcontentloaded',timeout:30000});}
        if(stopped!==null){rec.prerequisiteUnverified=true;rec.mutationGuard={status:'captured_by_direct_navigation',performed:false,reason:`earlier mutating step ${stopped} was not replayed; state before this navigate is unverified`};}
        const p=await probe(page);checkAbort();
        if(!p.signedIn){rec.error='signed_out_midrun';throw new Error('signed_out_midrun');}
        // Owner sessions can open ~every company: the app's selected company must still be the run's tenant on
        // EVERY step (a URL naming another company, or an in-app company switch, fails the video).
        if(owner){const cidNow=companyIdOf(page.url());if(String(p.lastCompanyId??'')!==expectedCompany||(cidNow!=null&&cidNow!==expectedCompany)){rec.error='tenant_mismatch';rec.tenantSeen={lastCompanyId:p.lastCompanyId??null,urlCompanyId:cidNow};throw new Error('tenant_mismatch');}}
        if(rec.index===0){const cid=companyIdOf(page.url());const sess=run.session?.companyIds??null;
          // Some scripts start on a URL without ?company_id=. Each automation account is scoped to its own
          // company only, so a session scoped to exactly the expected company (plus the tenant's name
          // visible on the page) verifies the tenant just as well.
          const sessionOnly=owner?String(p.lastCompanyId??'')===expectedCompany:Array.isArray(sess)&&sess.length===1&&String(sess[0])===String(expectedCompany);let nameOk=tenantNameVisible(p,T.key);
          // The company name renders after the shell loads (a cold first page can probe before it): settle and re-probe
          // for a bounded time before failing closed. The URL/session checks above are not relaxed.
          for(let w=0;!nameOk&&w<limits.loadingWaitMs/1000;w++){await page.waitForTimeout(1000);const q=await probe(page).catch(()=>null);if(q){Object.assign(p,q);nameOk=tenantNameVisible(q,T.key);}}
          run.tenant={urlCompanyId:cid,academyVisible:p.academy,...(T.key!=='academy'?{tenant:T.key,tenantName:T.name,tenantNameVisible:nameOk}:{}),session:sess,viaSession:cid==null&&sessionOnly};run.tenantVerified=(cid===expectedCompany||(cid==null&&sessionOnly))&&nameOk;
          if(!run.tenantVerified){rec.error='tenant_mismatch';throw new Error('tenant_mismatch');}}
        await settle();checkAbort();
        // A page still showing only a loading indicator is not today's UI: wait a bit longer, then record it.
        for(let w=0;w<limits.loadingWaitMs/1000&&await page.evaluate(`(${LOADING_FN})()`).catch(()=>false);w++)await page.waitForTimeout(1000);
        if(await page.evaluate(`(${LOADING_FN})()`).catch(()=>false)){rec.pageState='loading';run.findings.push({step:rec.index,kind:'page_still_loading',detail:`still loading after ${limits.loadingWaitMs/1000}s extra wait`});}
        // Ext D live reach facts (decideReach): main-document status, the address after redirects, whether this step's
        // own navigation was redirected, and whether the app's menu still leads to the step's page.
        {rec.finalUrl=page.url();
          const st=typeof gotoResp?.status==='function'?gotoResp.status():(docResp&&pathOf(docResp.url)===pathOf(rec.finalUrl)?docResp.status:null);
          rec.httpStatus=Number.isInteger(st)?st:null;
          let viaRedirect=false;try{viaRedirect=!!gotoResp?.request?.()?.redirectedFrom?.();}catch{}
          rec.redirected=gotoTo?(viaRedirect||(!!pathOf(gotoTo)&&pathOf(gotoTo)!==pathOf(rec.finalUrl))):(docResp&&pathOf(docResp.url)===pathOf(rec.finalUrl)?docResp.redirected:null);
          Object.assign(rec,navEntryFor(await page.evaluate(`(${NAV_FN})()`).catch(()=>null),step));}
        let today=null,res=null,cands=null;
        if(step.target&&['click','hover','view','type','press','upload'].includes(step.action)){
          const t=step.target,recordedRect=t.hint?.bbox??t.bbox??null;
          cands=await page.evaluate(`(${CANDIDATES_FN})(${JSON.stringify({sel:CANDIDATE_SEL,css:t.css??''})})`);
          res=resolveTarget(t,cands,{pageUrl:page.url()});today=res.candidate;
          const nextStep=script.steps.find(s=>s.index===step.index+1);
          const hrefMatches=nextStep?.url&&nextStep.url!==step.url?cands.filter(c=>c.visible&&c.href&&c.href.split(/[?#]/)[0]===nextStep.url.split(/[?#]/)[0]):[];
          rec.target={status:res.status,method:res.method,notes:res.notes,matches:res.matches.map(i=>cands[i]),recordedRect,rect:res.candidate?.bbox??null,delta:res.status==='resolved'?rectDelta(recordedRect,res.candidate.bbox):null,resolved:res.candidate,recordedName:t.name,recordedCss:t.css,diagnosticHrefMatches:hrefMatches};
        }
        if(closedFilterVerified&&!readPrerequisite&&/^\/account-surveillance\/rules\/violations\/\d+$/.test(pathOf(page.url())??'')){
          rec.closedRecord=await page.evaluate(`(${closedRecordWitness.toString()})()`).catch(()=>({verified:false,reason:'record_state_witness_failed'}));
          if(rec.closedRecord?.verified!==true)failReadPrerequisite(rec,'closed_record_state_not_verified');
        }
        await shoot(rec.index,rec);checkAbort();
        if(readPrerequisite)return;
        // Several elements carry the recorded name: pick the recorded one by its rect and (with the recording)
        // the recorded row/area; the choice and every alternative are kept as evidence (disambiguate.mjs).
        // Only NAME matches (never CSS-only ones: the recorded name is gone, which stays a finding).
        if(res?.status==='ambiguous'&&!['css','status_counter'].includes(res.method)&&res.matches.length>1){
          let recImg=null,todayImg=null;
          // The visual comparison reads CSS-px boxes as image px, which holds only at pixel ratio 1; at other ratios the
          // choice stays position-only (what these replays got before they matched the recording's size).
          if(recordingsDir&&step.media?.pre&&geometry.deviceScaleFactor===1){try{recImg=lumaPlane(decodePng(readFileSync(join(recordingsDir,step.media.pre))));todayImg=lumaPlane(decodePng(readFileSync(join(outDir,rec.screenshot))));}catch(e){rec.target.notes.push(`disambiguation_images_unavailable: ${String(e?.message||e).slice(0,80)}`);}}
          const t=step.target;const d=disambiguateTarget({matches:res.matches.map(i=>cands[i]),recordedRect:rec.target.recordedRect,recordedViewport:t.hint?.viewport??t.viewport??null,todayViewport:{w:geometry.viewport.width,h:geometry.viewport.height},recorded:recImg,today:todayImg});
          rec.target.disambiguation=d;
          if(d?.status==='resolved'){const ci=res.matches[d.chosen];res={status:'resolved',method:res.method,index:ci,candidate:cands[ci],matches:res.matches,notes:[...res.notes,`disambiguated:${d.method}:${d.reason}`]};today=res.candidate;
            Object.assign(rec.target,{status:'resolved',notes:res.notes,rect:today.bbox??null,delta:rectDelta(rec.target.recordedRect,today.bbox),resolved:today,ambiguousMatches:res.matches.length});}
          save();}
        if(step.action==='navigate'||step.action==='view')return;
        // Mutation guard: recorded semantics AND today's resolved element are both checked before acting.
        // Today's element only counts when it was found by name: a CSS-only match is never acted on anyway.
        const m=classifyStepMutation(step,res?.status==='resolved'&&res.method!=='css'?today:null);rec.mutation={...m,static:rec.mutation};
        const isMut=m.mutating||!!rec.mutation.static?.mutating;
        // A reviewed fixture spec may authorise this step on the run's own '[Studio QA]' records (network guard still applies).
        const fd=fixture?fixture.stepDecision(step,{mutating:isMut}):null;if(fd&&(fd.perform||fd.status))rec.fixtureDecision=fd;
        // Rehearsal needs today's element found by NAME (a CSS-only or unresolved target is never acted on).
        // On a verified draft-only page an element that never had a name (e.g. a rich-text question box) may be acted on
        // by position: recorded name empty, ONE same-role CSS match, same size, within 24 px of the recorded spot.
        const cssOk=res?.status==='resolved'&&res.method==='css'&&unnamedCssTargetOk(step,res,rec.target?.delta,page.url());
        if(cssOk)rec.target.notes.push('unnamed_css_on_draft_page');
        const rh=rehearse&&isMut&&!fd?.perform&&res?.status==='resolved'&&(res.method!=='css'||cssOk)?rehearsalFor(step,today,{pageUrl:page.url()}):null;
        if(isMut&&!fd?.perform&&!rh){stopped=rec.index;const ms={index:rec.index,action:step.action,reason:fd?.reason??(m.mutating?m.reason:rec.mutation.static.reason),targetName:step.target?.name??null};
          if(!run.mutationStop)run.mutationStop=ms;else (run.laterStops??=[]).push(ms); // a resumed replay can stop again
          rec.mutationGuard={status:fd?.status??'needs_fixture',performed:false,reason:ms.reason,
            fixture:fixtureEvidence(step,{pageUrl:page.url(),today,prevStep:script.steps.find(s=>s.index===step.index-1)})};
          ms.fixture=rec.mutationGuard.fixture;
          run.findings.push({step:rec.index,kind:'mutation_guard_stop',reason:ms.reason,detail:'pre-action screenshot taken; action NOT performed (needs a job-owned fixture record); later non-navigate steps not replayed'});return;}
        if(rh){rec.rehearsal=rh;rec.mutation.rehearsed=true;run.rehearsal.performed.push(rec.index);net.setTolerant(true);}
        // Spec-provided input on a control the recorder could not capture (e.g. a slider dragged during a 'hover'):
        // located by the spec's selector, which must match exactly one element.
        if(fd?.perform&&fd.kind==='set_slider'){fixture.beforeStep(step);rec.mutationGuard={status:'performed_on_fixture',performed:true,kind:fd.kind,fixture:fd.fixture};
          const sl=page.locator(fd.selector);const n=await sl.count();if(n!==1)throw new Error(`fixture_slider_not_unique:${n}`);await sl.hover({timeout:10000});await sl.focus();
          for(let k=0;k<20&&String(await sl.getAttribute('aria-valuenow'))!==String(fd.value);k++){const v=Number(await sl.getAttribute('aria-valuenow'));
            await page.keyboard.press(Number.isFinite(v)&&v>fd.value?'ArrowLeft':'ArrowRight');await page.waitForTimeout(150);}
          rec.performed=`set_slider:${await sl.getAttribute('aria-valuenow')}`;await settle();checkAbort();rec.fixtureCheck=await fixture.afterStep(step,requests,page);return;}
        if(step.action==='press'&&!step.target){await page.keyboard.press(String(step.key??step.value));rec.performed=`press:${step.key??step.value}`;await settle();return;}
        if(!res){rec.performed=false;run.findings.push({step:rec.index,kind:'no_target',detail:`${step.action} without a target; not performed`});return;}
        if(res.status!=='resolved'){rec.clicked=false;run.findings.push({step:rec.index,kind:`target_${res.status}`,matches:res.matches.length,notes:res.notes});
          if(closedCounterTarget(step.target,page.url())||(closedFilterVerified&&step.target?.role==='link'))failReadPrerequisite(rec,'closed_filter_or_donor_target_not_resolved');return;}
        // A CSS-only match means the recorded name is gone: never act on an element we cannot name.
        if(res.method==='css'&&!cssOk){rec.clicked=false;rec.target.notClickedReason='css_only_match';run.findings.push({step:rec.index,kind:'target_renamed',today:res.candidate.name,recorded:step.target.name});
          if(closedFilterVerified&&step.target?.role==='link')failReadPrerequisite(rec,'closed_donor_has_only_css_match');return;}
        const h=await page.evaluateHandle((i)=>window.__driftCandidates?.[i]??null,res.index);
        // Same naming as CANDIDATES_FN (form fields: label[for] / wrapping label / placeholder).
        const again=await h.evaluate(el=>{if(!el)return null;const c=(x)=>(x||'').replace(/\s+/g,' ').trim();let n=el.getAttribute('aria-label');
          if(!n&&/^(input|textarea|select)$/i.test(el.tagName)){const l=el.id&&document.querySelector('label[for="'+CSS.escape(el.id)+'"]');n=l?l.textContent:(el.closest('label')?.textContent||el.placeholder||'');}
          if(!n)n=el.title||el.innerText||el.textContent||'';n=c(n);return {name:n.length<=80?n:n.slice(0,80),href:el.href||null};}).catch(()=>null);
        const counterAgain=res.method==='status_counter'?await h.evaluate(statusCounterEvidence,EXCEPTION_STATUS_LABELS):null;
        if(!again||again.href!==(res.candidate.href??null)||again.name!==res.candidate.name||(res.method==='status_counter'&&JSON.stringify(counterAgain)!==JSON.stringify(res.candidate.statusCounter))){rec.target.status='ambiguous';rec.target.notes.push('dom_changed_before_action');run.findings.push({step:rec.index,kind:'target_ambiguous',detail:'element changed between resolve and action; not performed'});
          if(res.method==='status_counter'||(closedFilterVerified&&step.target?.role==='link'))failReadPrerequisite(rec,'closed_filter_or_donor_changed_before_action');return;}
        if(fd?.perform){fixture.beforeStep(step);rec.mutationGuard={status:'performed_on_fixture',performed:true,kind:fd.kind,fixture:fd.fixture};}
        const fixtureDone=async()=>{if(fd?.perform){checkAbort();rec.fixtureCheck=await fixture.afterStep(step,requests,page);}};
        if(fd?.perform&&fd.kind==='type'){await h.fill(String(fd.value),{timeout:10000});rec.performed='type';rec.typedValue=fd.value;await settle();await fixtureDone();return;}
        if(rh?.kind==='type'){await h.fill(String(step.value),{timeout:10000});rec.performed='type';await settle();return;}
        if(step.action==='hover'){await h.hover({timeout:10000});rec.performed='hover';await page.waitForTimeout(800);return;}
        if(step.action==='press'){await h.focus().catch(()=>{});await page.keyboard.press(String(step.key??step.value));rec.performed=`press:${step.key??step.value}`;await settle();return;}
        const before=page.url();await h.click({timeout:10000});rec.clicked=true;rec.performed='click';
        await page.waitForURL(u=>u.href!==before,{timeout:5000}).catch(()=>{});await settle();rec.afterClickUrl=page.url();
        if(res.method==='status_counter'){
          let witness={verified:false,reason:'closed_filter_not_verified'};
          for(let w=0;w<=Math.ceil(limits.loadingWaitMs/1000);w++){
            witness=await page.evaluate(`(${closedFilterWitness.toString()})()`).catch(()=>({verified:false,reason:'closed_filter_witness_failed'}));
            if(witness?.verified===true||res.candidate.statusCounter.count==='0')break;
            if(w<Math.ceil(limits.loadingWaitMs/1000))await page.waitForTimeout(1000);
          }
          rec.statusFilter={expected:'CLOSED',verified:witness?.verified===true,witness};
          if(!rec.statusFilter.verified){failReadPrerequisite(rec,'closed_filter_did_not_prove_closed_rows');return;}
          closedFilterVerified=true;
        }
        const next=script.steps.find(s=>s.index===step.index+1);
        if(closedFilterVerified&&step.target?.role==='link'&&next?.url){
          const expected=new URL(next.url),actual=new URL(page.url());
          const contextOk=actual.origin==='https://app.hadrius.com'&&actual.pathname===expected.pathname
            &&/^\/account-surveillance\/rules\/violations\/\d+$/.test(actual.pathname)
            &&JSON.stringify(actual.searchParams.getAll('source'))==='["overview"]'&&JSON.stringify(actual.searchParams.getAll('filters'))==='["CLOSED"]'
            &&actual.searchParams.getAll('company_id').length<=1&&(!actual.searchParams.has('company_id')||actual.searchParams.get('company_id')===String(expectedCompany));
          if(!contextOk){failReadPrerequisite(rec,'closed_donor_navigation_context_not_verified');return;}
          rec.closedRecord=await page.evaluate(`(${closedRecordWitness.toString()})()`).catch(()=>({verified:false,reason:'record_state_witness_failed'}));
          if(rec.closedRecord?.verified!==true){failReadPrerequisite(rec,'closed_record_state_not_verified');return;}
        }
        // A recorded URL the app now redirects (next.config.js redirects(), e.g. /account/settings/templates/new ->
        // /templates/new) is the same page under a new address, not a changed flow. Client-side navigation applies the
        // redirect at an unpredictable moment, so the same replay landed on either path. The recorded URL is resolved
        // with a read-only GET (it follows the app's own redirects); a match is kept as a note, never as a flow change.
        const resolve=async(u)=>page.evaluate((x)=>fetch(x,{credentials:'include',redirect:'follow'}).then(r=>r.url).catch(()=>null),u).catch(()=>null);
        // Either side may be the old alias: a recording made after the move expects /templates/new while a client-side
        // navigation can still show /account/settings/templates/new before the redirect applies. Both are resolved.
        const lands=async(url)=>{const here=page.url();if(pathOf(here)===pathOf(url))return true;
          const [a,b]=await Promise.all([resolve(url),resolve(here)]);
          return (!!a&&pathOf(a)===pathOf(here))||(!!b&&pathOf(b)===pathOf(url))||(!!a&&!!b&&pathOf(a)===pathOf(b));};
        const flowCheck=async(kind,expected)=>{if(await lands(expected))run.findings.push({step:rec.index,kind:'click_destination_redirected',expected,actual:page.url()});
          else run.findings.push({step:rec.index,kind,expected,actual:page.url()});};
        if(next?.url&&next.url!==step.url&&pathOf(page.url())!==pathOf(next.url))await flowCheck('click_destination_differs',next.url);
        if(next?.url&&next.url===step.url&&pathOf(page.url())!==pathOf(step.url))await flowCheck('click_navigated_unexpectedly',step.url);
        if(flowEvidence&&next?.url&&!next.drawn&&!fd?.perform){checkAbort();await afterClickEvidence(rec,next);}
        checkAbort();await fixtureDone();
      })(),limits.stepMs,`step${step.index}`);}
      catch(e){rec.error=rec.error??e.message;if(closedCounterTarget(step.target,step.url)||(closedFilterVerified&&step.target?.role==='link'))failReadPrerequisite(rec,'closed_filter_or_donor_capture_failed');if(/aborted|tenant|signed_out|overall/.test(e.message)||syncAbort()){run.aborted=abortReason??e.message;break;}}
      if(syncAbort()){run.aborted=abortReason;save();break;}
      // After a rehearsal, an aborted write (never sent) means the form tried to save: stop here gracefully. This
      // step's screenshot was taken before its action, but a delayed write may already have shown an error, so the
      // step is not counted as captured evidence either.
      if(rehearse&&stopped===null&&net.tolerated()>toleratedBefore){stopped=rec.index;
        const w=requests.filter(r=>r.tolerated).slice(toleratedBefore).map(r=>`${r.method} ${r.path} (${r.reason})`);
        run.rehearsal.writeBlocked={index:rec.index,requests:w};
        const ms={index:rec.index,action:step.action,reason:'rehearsal_write_blocked',targetName:step.target?.name??null};
        if(!run.mutationStop)run.mutationStop=ms;else (run.laterStops??=[]).push(ms);
        rec.mutationGuard={status:'needs_fixture',performed:!!rec.performed,reason:'rehearsal_write_blocked',blockedRequests:w,
          fixture:fixtureEvidence(step,{pageUrl:page.url(),prevStep:script.steps.find(s=>s.index===step.index-1)})};
        run.findings.push({step:rec.index,kind:'rehearsal_write_blocked',requests:w,detail:'the app tried to save during a rehearsed step; the request was aborted before leaving the browser; later non-navigate steps not replayed'});}
      // Rehearsal mode resumes after a stop once a navigate step has freshly loaded a page: later read-only steps are
      // replayed again (each still checked by the guard), marked prerequisiteUnverified because the skipped action's
      // effect (e.g. the employee being deactivated) is not present.
      else if(rehearse&&stopped!==null&&step.action==='navigate'&&rec.screenshot&&!rec.error&&rec.pageState!=='loading'){
        resumedFrom=stopped;stopped=null;rec.resumesReplay=true;run.rehearsal.resumedAt.push(rec.index);}
      save();
    }
    const unverified=run.steps.filter(s=>['needs_fixture','needs_human'].includes(s.mutationGuard?.status)).length;
    run.status=run.aborted?'aborted':run.steps.length===script.steps.length&&run.steps.every(s=>s.screenshot||['needs_fixture','needs_human'].includes(s.mutationGuard?.status))?(unverified?'captured_partial_mutation_guard':'captured'):'partial';
    if(fixture&&run.steps.some(s=>s.fixtureCheck&&!s.fixtureCheck.ok)&&run.status==='captured')run.status='captured_fixture_check_failed';
  }catch(e){run.status=/^aborted/.test(e.message)?'aborted':'error';run.error=e.message;run.aborted=run.aborted??syncAbort()??(/^aborted/.test(e.message)?e.message:null);}
  finally{clearTimeout(overall);
    // Fixture teardown always runs (error/abort included) while the signed-in page is still open; whatever it
    // cannot finish stays journaled and is reconciled by the next run.
    if(fixture){net.setStep('teardown');try{if(page&&!page.isClosed())await fixture.teardown(page);else run.fixture.teardownSkipped='page_closed';}catch(e){run.fixture.teardownError=String(e?.message||e).slice(0,200);}
      const fin=fixture.finish(run.status);Object.assign(run.fixture,{status:fin.clean?'clean':'dirty',dirty:fin.dirty,report:fixture.report});}
    await ctx.close().catch(()=>{});if(syncAbort()&&run.status!=='error'){run.status='aborted';run.aborted=abortReason;}run.finishedAt=new Date().toISOString();save();}
  return run;
}

/** Signed-in, tenant-verified, guarded headless page for fixture maintenance (reconcile/sweep without a replay).
 *  Same preflight + unattended sign-in as captureRun; every non-GET goes through createRequestGuard({allow}). */
export async function withAppPage({profileDir=null,startUrl,tenant=null,expectedCompany=null,allow=[],pageInit=null,fn,log=console.log,
  ensureSession=null,chromium:chromiumOverride=null}){
  const rt=resolveRunTenant({tenant,profileDir,expectedCompany});if(!rt.ok)return {status:'tenant_check_failed',problem:rt.problem};const T=rt.tenant;
  profileDir=profileDir??tenantProfileDir(T.key,REPO);expectedCompany=String(T.companyId);
  if(companyIdOf(startUrl)!==expectedCompany)return {status:'tenant_check_failed',problem:'start_url_company_not_tenant'};
  ensureSession=ensureSession??(T.key==='academy'?ensureAcademySession:(o)=>ensureTenantSession({tenant:T.key,...o}));
  let bridgeStatus=null;try{bridgeStatus=await (await fetch('http://127.0.0.1:8787/render/status',{signal:AbortSignal.timeout(5000)})).json();}catch{}
  const problems=preflight({profileDir,bridgeStatus,psOutput:execFileSync('ps',['-axww','-o','pid,command'],{encoding:'utf8'})});
  if(problems.length)return {status:'preflight_failed',problems};
  const {chromium}=chromiumOverride?{chromium:chromiumOverride}:await import('playwright');const net=createRequestGuard({allow});
  if(isDriftProfile(profileDir)){const guarded={launchPersistentContext:async(dir,opts)=>{const c=await chromium.launchPersistentContext(dir,{...opts,serviceWorkers:'block'});await net.attach(c,'auto_login','session');return c;}};
    const res=await ensureSession({profileDir,chromium:guarded,onLog:(m)=>log(`[session] ${m}`)}).catch(e=>({status:'unexpected',detail:String(e?.message||e)}));
    if(!SESSION_OK.includes(res?.status))return {status:'session_failed',session:res?.status,requests:net.requests};}
  const ctx=await chromium.launchPersistentContext(profileDir,{viewport:VIEWPORT,acceptDownloads:false,serviceWorkers:'block',headless:true});
  try{await net.attach(ctx);if(pageInit)await ctx.addInitScript(pageInit);const page=ctx.pages()[0]||await ctx.newPage();
    await page.goto(startUrl,{waitUntil:'domcontentloaded',timeout:30000});await page.waitForLoadState('networkidle',{timeout:15000}).catch(()=>{});await page.waitForTimeout(1500);
    const p=await page.evaluate(probeExpr(T.key)).catch(()=>null);
    if(!p||!signedInFromProbe(p)||companyIdOf(page.url())!==expectedCompany||!tenantNameVisible(p,T.key))return {status:'tenant_check_failed',requests:net.requests};
    const result=await fn(page);return {status:net.failure()?'aborted':'ok',aborted:net.failure(),result,requests:net.requests};
  }finally{await ctx.close().catch(()=>{});}
}

function arg(args,name){const i=args.indexOf(name);return i>=0?args[i+1]:undefined;}
export async function main(args=process.argv.slice(2)){
  const scriptPath=arg(args,'--script'),profileDir=arg(args,'--profile'),outDir=arg(args,'--out');
  if(!scriptPath||!outDir)throw new Error('usage: capture.mjs --script SCRIPT --out NEW_DIR [--tenant academy|sandbox] [--profile /abs/.browser-profile-drift[-sandbox]|.browser-profile-ai-N] [--session automation|owner] [--rehearse] [--recordings DIR]');
  if(!existsSync(dirname(resolve(outDir))))throw new Error('output parent missing');
  // Without --tenant the script's company_id decides; a script naming no company runs as Academy only with an explicit --tenant academy.
  let tenant=arg(args,'--tenant')??null;
  if(!tenant&&!profileDir){const d=detectScriptTenant(JSON.parse(readFileSync(resolve(scriptPath),'utf8')));if(d.status!=='ok')throw new Error(`tenant_${d.status}: ${d.reason} (pass --tenant)`);tenant=d.tenant;}
  // Recorded frames (as weekly.mjs passes them): target disambiguation and the replay's window size (recordedGeometry).
  const recId=JSON.parse(readFileSync(resolve(scriptPath),'utf8')).recording?.id,recDir=arg(args,'--recordings')??(recId?join(REPO,'out','_recordings',recId):null);
  const run=await captureRun({scriptPath:resolve(scriptPath),profileDir:profileDir?resolve(profileDir):null,tenant,outDir:resolve(outDir),rehearse:args.includes('--rehearse'),session:arg(args,'--session')??'automation',
    recordingsDir:recDir&&existsSync(recDir)?recDir:null});
  console.log(JSON.stringify({status:run.status,session:run.session,signedIn:run.signedIn,tenantVerified:run.tenantVerified,aborted:run.aborted,mutationStop:run.mutationStop,rehearsal:run.rehearsal??null,findings:run.findings,steps:run.steps.map(s=>({index:s.index,screenshot:s.screenshot,url:s.todayUrl,target:s.target?.status,guard:s.mutationGuard?.status,rehearsed:s.rehearsal?.kind??null,error:s.error}))},null,2));
  return run;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().catch(e=>{console.error(e.message);process.exitCode=1;})
  .finally(()=>import('./owner-session.mjs').then(m=>m.releaseOwnerConnection()).catch(()=>{})); // the shared Chrome connection, if any
