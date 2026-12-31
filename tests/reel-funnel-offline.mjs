// Dependency-free synthetic regression. Does not import auth SDK or contact production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {reelFunnelProperties,checkoutOutcomeEvent,shouldFireSignupCompleted} from '../lib/funnel-events.ts';
import {track} from '../lib/analytics.ts';
const id='0123456789abcdef', pair={content_id:'record:'+id,utm_content:'reel_v1_permitbreakdownreel_record_'+id};
let passed=0;
function verify(fn) { fn(); passed++; }
verify(()=>assert.deepEqual(reelFunnelProperties({...pair,email:'synthetic@example.invalid',name:'Synthetic'}),{...pair,attribution_kind:'record_reel_cta'}));
verify(()=>assert.ok(reelFunnelProperties({...pair,utm_content:'reel_v1_threejobsmissedreel_record_'+id})));
for(const malformed of [null,{}, {content_id:pair.content_id},{utm_content:pair.utm_content},{...pair,content_id:'record:ffffffffffffffff'},{...pair,utm_content:'synthetic@example.invalid'},{...pair,utm_content:'reel_v1_unadmitted_record_'+id},{...pair,utm_content:pair.utm_content+'\n'},{...pair,content_id:'https://example.invalid'},{...pair,utm_content:pair.utm_content+'x'.repeat(600)}]) verify(()=>assert.equal(reelFunnelProperties(malformed),undefined));
const requests=[];
globalThis.fetch=async (url,init)=>{requests.push({url,body:JSON.parse(init.body),headers:init.headers});return {ok:true}};
track(undefined,'signup_page_view',{plan:'starter',properties:reelFunnelProperties(pair)});
track(async()=>'SYNTHETIC','signup_completed',{plan:'starter',properties:reelFunnelProperties(pair)});
track(async()=>'SYNTHETIC','checkout_resume_started',{plan:'starter',properties:reelFunnelProperties(pair)});
await new Promise(r=>setImmediate(r));
verify(()=>assert.equal(requests.length,3));
for (const req of requests) verify(()=>{assert.deepEqual(req.body.properties,{...pair,attribution_kind:'record_reel_cta'});assert.equal(req.body.client_reference_id,undefined);assert.equal(req.body.user_id,undefined);assert.equal(req.body.email,undefined);});
verify(()=>assert.equal(shouldFireSignupCompleted(true,true),false));
verify(()=>assert.equal(shouldFireSignupCompleted(false,true),true));
verify(()=>assert.deepEqual(checkoutOutcomeEvent('error'),{event:'checkout_creation_failed',reason:'stripe_create_failed'}));
verify(()=>assert.equal(checkoutOutcomeEvent('active_subscription'),null));
verify(()=>assert.ok(fs.readFileSync(new URL('../app/sign-up/[[...sign-up]]/page.tsx',import.meta.url),'utf8').includes('reelContext={reelFunnelProperties(params)}')));
verify(()=>assert.equal((fs.readFileSync(new URL('../components/analytics/SignupFunnelTracker.tsx',import.meta.url),'utf8').match(/properties: (reelContext|\{ \.\.\.reelContext)/g)||[]).length,2));
verify(()=>assert.equal((fs.readFileSync(new URL('../app/checkout/resume/page.tsx',import.meta.url),'utf8').match(/reelFunnelProperties\(params\)/g)||[]).length,4));
console.log(passed+' exact-head offline assertions passed; '+requests.length+' mocked requests; zero network');
