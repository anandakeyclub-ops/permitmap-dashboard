// Offline checkout receipt checks (no network, no payment). Run:
//   node --experimental-vm-modules tests/checkout-receipts-offline.mjs
// Harness by ChatGPT (permit-bot#3197), paths adapted to this repo.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';
import {stripTypeScriptTypes} from 'node:module';
const root=path.join(path.dirname(fileURLToPath(import.meta.url)),'..');
const ctr={events:[],stripeRequests:[],simulatedSessions:new Map(),mode:'ok',auth:'SYNTH_USER',email:'synthetic@example.invalid',metadata:{},fetchMode:'ok',aborts:0,subState:'',subCalls:0,warnings:[]};
const context=vm.createContext({process:{env:{STRIPE_SECRET_KEY:'synthetic-no-network',ANALYTICS_INGEST_KEY:'synthetic-no-network'}},URLSearchParams,AbortController,setTimeout,clearTimeout,
  fetch:async(url,init)=>{
    assert.equal(url,'https://permitmap-api.onrender.com/analytics/event');
    ctr.events.push(JSON.parse(init.body));
    if(ctr.fetchMode==='throw')throw new Error('synthetic telemetry failure');
    if(ctr.fetchMode==='hang'){init.signal.addEventListener('abort',()=>ctr.aborts++);return new Promise(()=>{});}
    return {status:ctr.fetchMode==='softack'?202:200,json:async()=>({ok:ctr.fetchMode!=='softack'})};
  },console:{warn:(...args)=>ctr.warnings.push(args)}});
const files={route:'app/api/checkout/route.ts',session:'lib/checkout-session.ts',intent:'lib/checkout-intent.ts',funnel:'lib/funnel-events.ts'};
const modules={};
for(const [k,file] of Object.entries(files))modules[k]=new vm.SourceTextModule(stripTypeScriptTypes(fs.readFileSync(path.join(root,file),'utf8'),{mode:'strip'}).replace(/import \{ NextRequest, NextResponse \}/,'import { NextResponse }'),{context});
const mockStripe=class {constructor(){
  this.checkout={sessions:{create:async(params,opts)=>{
    ctr.stripeRequests.push({params,opts});
    if(ctr.mode==='error')throw new Error('synthetic provider private detail');
    if(ctr.mode==='noUrl')return {id:'cs_test_nourl',url:null};
    if(ctr.mode==='noId')return {url:'https://checkout.stripe.com/synthetic-nonreceipt'};
    if(ctr.mode==='invalidId')return {id:'not-a-session',url:'https://checkout.stripe.com/synthetic-nonreceipt'};
    const k=opts?.idempotencyKey;
    if(!ctr.simulatedSessions.has(k))ctr.simulatedSessions.set(k,{id:'cs_test_synth'+ctr.simulatedSessions.size,url:'https://checkout.stripe.com/synthetic-session-'+ctr.simulatedSessions.size});
    return ctr.simulatedSessions.get(k);
  }}};
  this.subscriptions={list:async()=>{ctr.subCalls++;return {data:ctr.subState?[{status:ctr.subState}]:[]};}};
}};
const deps={'next/server':{NextResponse:{json:(body,init)=>({body,status:init.status})}},stripe:{default:mockStripe},'@clerk/nextjs/server':{auth:async()=>({userId:ctr.auth}),clerkClient:async()=>({users:{getUser:async()=>({primaryEmailAddress:ctr.email?{emailAddress:ctr.email}:null,emailAddresses:[],publicMetadata:ctr.metadata})}})}};
await modules.route.link(s=>{for(const [suffix,k] of [['checkout-session','session'],['checkout-intent','intent'],['funnel-events','funnel']])if(s.endsWith(suffix))return modules[k];const v=deps[s];assert.ok(v,s);return new vm.SyntheticModule(Object.keys(v),function(){for(const [k,x] of Object.entries(v))this.setExport(k,x)},{context});});
await modules.route.evaluate();
const pair={content_id:'record:0123456789abcdef',utm_content:'reel_v1_permitbreakdownreel_record_0123456789abcdef',email:'fixture@example.invalid',name:'SYNTHETIC'};
const req=(plan,attribution=pair)=>({json:async()=>({plan,attribution})});
const put=modules.route.namespace.POST;
const created=()=>ctr.events.filter(e=>e.event_name==='stripe_checkout_created');
const failed=()=>ctr.events.filter(e=>e.event_name==='checkout_creation_failed');
const a=await put(req('starter')),b=await put(req('pro')),c=await put(req('starter'));
assert.equal(a.status,200);assert.equal(b.status,200);assert.equal(c.status,200);
assert.equal(ctr.stripeRequests.length,3);assert.equal(ctr.simulatedSessions.size,2);
assert.equal(a.body.url,c.body.url);assert.notEqual(a.body.url,b.body.url);
assert.deepEqual(Object.keys(a.body),['url']);assert.deepEqual(Object.keys(b.body),['url']);
assert.equal(created().length,3);assert.equal(new Set(created().map(e=>e.stripe_session_id)).size,2);assert.equal(failed().length,0);
for(const e of ctr.events){assert.equal(e.properties.content_id,pair.content_id);assert.equal(e.properties.utm_content,pair.utm_content);assert.equal(e.properties.attribution.email,undefined);assert.equal(e.properties.attribution.name,undefined);assert.ok(!JSON.stringify(e).includes('https://checkout.stripe.com'));}
assert.equal(ctr.stripeRequests[0].params.metadata.email,undefined);
assert.equal(ctr.stripeRequests[0].params.subscription_data.trial_period_days,14);
assert.equal(ctr.stripeRequests[0].opts.idempotencyKey,ctr.stripeRequests[2].opts.idempotencyKey);
ctr.mode='error';await assert.rejects(put(req('team')), /synthetic provider private detail/);assert.equal(failed().at(-1).properties.reason,'stripe_create_failed');assert.ok(!JSON.stringify(ctr.events).includes('synthetic provider private detail'));
ctr.mode='noUrl';assert.equal((await put(req('team'))).body.url,null);assert.equal(failed().at(-1).properties.reason,'stripe_create_failed');
ctr.mode='noId';assert.equal((await put(req('team'))).status,200);assert.equal(failed().length,2);assert.equal(ctr.warnings.at(-1)[2],'receipt_missing');
ctr.mode='invalidId';assert.equal((await put(req('team'))).status,200);assert.equal(failed().length,2);assert.equal(ctr.warnings.at(-1)[2],'receipt_missing');
ctr.mode='ok';let n=ctr.stripeRequests.length;assert.equal((await put(req('bogus'))).status,400);assert.equal(failed().at(-1).properties.reason,'server_error');assert.equal(ctr.stripeRequests.length,n);
ctr.email=null;assert.equal((await put(req('team'))).status,400);assert.equal(ctr.stripeRequests.length,n);ctr.email='synthetic@example.invalid';
ctr.auth=null;let p=ctr.events.length;assert.equal((await put(req('team'))).status,401);assert.equal(ctr.events.length,p);assert.equal(ctr.stripeRequests.length,n);ctr.auth='SYNTH_USER';
ctr.metadata={stripe_subscription_id:'sub_synth',billing_status:'active'};p=failed().length;assert.equal((await put(req('team'))).status,409);assert.equal(failed().length,p);assert.equal(ctr.stripeRequests.length,n);
ctr.metadata={stripe_customer_id:'cus_synth'};ctr.subState='trialing';assert.equal((await put(req('team'))).status,409);assert.equal(ctr.subCalls,1);assert.equal(ctr.stripeRequests.length,n);assert.equal(failed().length,p);ctr.metadata={};ctr.subState='';
let invalid={...pair,content_id:'record:fedcba9876543210'};await put(req('team',invalid));assert.equal(created().at(-1).properties.content_id,undefined);assert.equal(created().at(-1).properties.utm_content,undefined);assert.equal(created().at(-1).properties.attribution_kind,undefined);
ctr.fetchMode='throw';assert.equal((await put(req('team'))).status,200);assert.equal(created().at(-1).source,'checkout_api_authenticated');
ctr.fetchMode='softack';assert.equal((await put(req('team'))).status,200);assert.equal(ctr.warnings.at(-1)[2],'not_accepted');
ctr.fetchMode='hang';let t=performance.now();assert.equal((await put(req('team'))).status,200);let elapsed=Math.round(performance.now()-t);assert.ok(elapsed<2000,elapsed);assert.equal(ctr.aborts,3);
assert.equal(failed().length,4);assert.ok(ctr.warnings.every(w=>w.length===3&&!JSON.stringify(w).includes('fixture@')));
console.log(JSON.stringify({pass:true,distinct_first_three:2,success_receipts:created().length,categorized_failures:failed().length,guarded_409_paths:2,no_provider_calls_for_invalid_unauth_or_guards:true,valid_pair_flat_and_nested_without_name_email:true,malformed_pair_not_flat:true,unchanged_response_and_idempotency:true,hanging_telemetry_budget_ms:elapsed,aborted:ctr.aborts,network_calls:0}));
