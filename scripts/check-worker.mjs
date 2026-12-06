import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {checkGuestMessages} from './check-guest-messages.mjs';

const telegramCalls=[];
const serveAssets = async request => {
  const pathname=new URL(request.url).pathname;
  const file=pathname==='/' ? 'index.html' : pathname.slice(1);
  if(!['index.html','app.js','errors.js','gallery.js','event-actions.js','guest-messages.js','style.css'].includes(file))return new Response('Not found',{status:404});
  const headers={'Content-Type':file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html'};
  if(file==='index.html') {
    headers.ETag='"fixture-index"';headers['Last-Modified']='Thu, 01 Oct 2026 00:00:00 GMT';
    if(request.headers.get('If-None-Match')===headers.ETag || request.headers.get('If-Modified-Since')===headers['Last-Modified'])return new Response(null,{status:304,headers});
  }
  return new Response(await readFile('public/'+file),{headers});
};

async function checkTestAccess() {
  // Each fixture has its own D1 and mock transport; no live bot or user data is used.
  const admin=710001,seedUser=710101,blockedUser=710102,otherUser=710103;
  const authData=uid=>{
    const params=new URLSearchParams({auth_date:String(Math.floor(Date.now()/1000)),user:JSON.stringify({id:uid,first_name:'Access tester'}),query_id:'access-query'});
    const data=[...params.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([key,value])=>`${key}=${value}`).join('\n');
    const key=createHmac('sha256','WebAppData').update('access-test-token').digest();
    params.set('hash',createHmac('sha256',key).update(data).digest('hex'));return params.toString();
  };
  async function fixture(bindings={}) {
    const calls=[];
    const worker=new Miniflare(convertV4MiniflareOptions({workers:[{
      name:'test-access',modules:true,scriptPath:'.wrangler/build/worker.js',compatibilityDate:'2026-10-05',compatibilityFlags:['nodejs_compat'],d1Databases:['DB'],
      bindings:{APP_ENV:'development',TEST_WHITELIST_ENABLED:'true',SUPER_ADMIN_ID:String(admin),BOT_USERNAME:'fictionalAccessBot',APP_URL:'https://access.test/app',TELEGRAM_BOT_TOKEN:'access-test-token',TELEGRAM_WEBHOOK_SECRET:'access-test-secret',...bindings},
      serviceBindings:{ASSETS:serveAssets},
      outboundService:async request=>{
        const method=new URL(request.url).pathname.split('/').at(-1);
        const params=request.headers.get('Content-Type')?.includes('application/json')?await request.clone().json():null;
        calls.push({method,params});
        if(request.url.includes('/file/bot'))return new Response(new Uint8Array([255,216,255]),{headers:{'Content-Type':'image/jpeg'}});
        return Response.json({ok:true,result:method==='getFile'?{file_path:'photos/access.jpg'}:{}});
      }
    }]}));
    try {
      const db=await worker.getD1Database('DB');
      await db.exec((await readFile('migrations/0001_initial.sql','utf8')).replace(/\n/g,' '));
      for(const path of ['migrations/0002_delivery_lease.sql','migrations/0003_mini_app.sql'])await db.exec(await readFile(path,'utf8'));
      const api=(path,uid=blockedUser,method='GET',input)=>worker.dispatchFetch('https://access.test/api/'+path,{method,headers:{Authorization:'tma '+authData(uid),'Content-Type':'application/json'},...(input===undefined?{}:{body:JSON.stringify(input)})});
      const update=async body=>{
        for(let attempt=0;attempt<12;attempt++){
          const response=await worker.dispatchFetch('https://access.test/telegram',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':'access-test-secret'},body:JSON.stringify(body)});
          const text=await response.text();
          if(response.status===503 && attempt<11){await new Promise(resolve=>setTimeout(resolve,Math.min(25*(attempt+1),200)));continue;}
          assert.equal(response.status,200,text);return;
        }
      };
      const message=(update_id,text,uid=admin,extra={})=>update({update_id,message:{from:{id:uid,first_name:'Access tester'},chat:{id:uid,type:'private'},text,...extra}});
      const setting=async()=>{const row=await db.prepare("SELECT value FROM app_settings WHERE key='test-whitelist'").first();return row?JSON.parse(row.value):null;};
      const saveSetting=value=>db.prepare("INSERT INTO app_settings(key,value) VALUES ('test-whitelist',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(value).run();
      const records=async()=>(await db.prepare('SELECT kind,id,data FROM records ORDER BY kind,id').all()).results;
      return {worker,db,calls,api,update,message,setting,saveSetting,records};
    }catch(error){await worker.dispose();throw error;}
  }
  const access=await fixture({WHITELIST_USER_IDS:String(seedUser)});
  try {
    const {worker,db,calls,api,update,message,setting,saveSetting,records}=access;
    assert.equal((await worker.dispatchFetch('https://access.test/api/bootstrap')).status,401);
    assert.equal((await api('bootstrap',seedUser)).status,200);
    assert.equal((await api('bootstrap',admin)).status,200,'The configured admin must remain able to manage testers.');
    assert.equal((await api('admin/analytics',seedUser)).status,403,'Analytics must require server-side super admin access.');
    assert.equal((await worker.dispatchFetch('https://access.test/api/admin/analytics')).status,401);
    assert.equal((await api('admin/analytics?days=365',admin)).status,400);
    assert.equal((await api('admin/analytics?timezone=Bad%2FZone',admin)).status,400);
    const analyticsResponse=await api('admin/analytics?days=7&timezone=UTC',admin);
    assert.equal(analyticsResponse.status,200);assert.equal(analyticsResponse.headers.get('Cache-Control'),'no-store');
    const analytics=await analyticsResponse.json();
    assert.equal(analytics.daily.length,7);assert.equal(analytics.totals.users,2);
    assert.equal(analytics.totalUsers,2);
    assert.doesNotMatch(JSON.stringify(analytics),/Access tester|firstName|username|phone|"id"/);
    // Hold delivery so command retries can be checked against the exact durable outbox.
    await db.prepare("INSERT INTO delivery_lease(id,owner,expires) VALUES (1,'access-fixture',unixepoch()+3600)").run();
    const eventId='7100000000000001',inviteToken='71000000000000000000000000000001',cohostToken='71000000000000000000000000000002',mediaId='710000000001';
    const event={id:eventId,owner:admin,title:'Private access fixture',when:'Future test event',startsAt:'2099-12-05T18:00:00Z',timezone:'UTC',location:'Fictional venue',description:'',invitationMode:'named',oneTimeInvite:true,guests:{[blockedUser]:{name:'Existing tester',status:'yes',invitationToken:inviteToken}},invitees:{[inviteToken]:{name:'Named tester',participants:1,participantMode:'preset'}},permissions:{guestList:true,uploadMedia:true,viewMedia:true},banner:'access-banner',media:[{id:mediaId,fileId:'access-image',type:'photo',name:'fictional.jpg',user:blockedUser}],cohostLinks:[{id:'7100000000000002',token:cohostToken,label:'Test co-host',status:'pending',cohost:null,createdAt:'2026-01-01T00:00:00Z'}]};
    await db.prepare("INSERT INTO records(kind,id,data) VALUES ('events',?,?)").bind(eventId,JSON.stringify(event)).run();
    await db.prepare("INSERT INTO records(kind,id,data) VALUES ('preferences',?,?)").bind(String(blockedUser),JSON.stringify({profilePhoto:'access-profile',timezone:'UTC'})).run();
    const beforeAnalytics=await records();
    const totalsByRange=await Promise.all([7,30,90].map(async days=>(await (await api('admin/analytics?days='+days,admin)).json()).totalUsers));
    assert.deepEqual(totalsByRange,[3,3,3],'All-time total includes legacy owners/guests and is independent of date range.');
    assert.deepEqual(await records(),beforeAnalytics,'Analytics must not mutate user/event records.');
    const beforeDenied=await records(),beforeCalls=calls.length;
    for(const [path,method,input] of [
      ['bootstrap','GET'],['explore?timezone=UTC','GET'],['profile/photo','GET'],['profile/photo','DELETE'],['profile/photo','POST',{}],['branding/icon','GET'],
      [`events/${eventId}`,'GET'],[`events/${eventId}/banner`,'GET'],[`events/${eventId}/banner`,'POST',{}],
      [`events/${eventId}/gallery`,'GET'],[`events/${eventId}/upload-qr`,'GET'],[`events/${eventId}/media/${mediaId}`,'GET'],[`events/${eventId}/media/${mediaId}/thumbnail`,'GET'],[`events/${eventId}/media/${mediaId}/send`,'POST',{}],
      ['preferences','POST',{timezone:'Europe/London'}],['events','POST',{}],['admin/overview','GET']
    ]){
      const response=await api(path,blockedUser,method,input);
      assert.equal(response.status,403,path+' must enforce test access before its route handler.');
      assert.equal(response.headers.get('Cache-Control'),'no-store');
      const body=await response.json();assert.match(body.error,/test|access/i);
      assert.doesNotMatch(JSON.stringify(body),/710001|710101|Private access fixture|Fictional venue|access-profile/);
    }
    assert.equal(calls.length,beforeCalls,'Denied profile, banner and media requests must not call Telegram.');
    assert.deepEqual(await records(),beforeDenied,'Denied API requests must not change profiles, events or sessions.');
    for(const [offset,text] of ['/new',`/start e_${eventId}`,`/start i_${eventId}_${inviteToken}`,`/start c_${eventId}_${cohostToken}`].entries())await message(710010+offset,text,blockedUser);
    await update({update_id:710020,callback_query:{id:'blocked-callback',from:{id:blockedUser,first_name:'Access tester'},data:`r:${eventId}:no:0`}});
    assert.deepEqual(await records(),beforeDenied,'Old callbacks and deep links must not bypass test access or claim invitations.');
    const callbackDenial=await db.prepare("SELECT params FROM outbox WHERE method='answerCallbackQuery' AND json_extract(params,'$.callback_query_id')='blocked-callback'").first();
    assert.ok(callbackDenial);assert.match(JSON.parse(callbackDenial.params).text,/test|access/i);
    await update({update_id:710021,pre_checkout_query:{id:'blocked-checkout',from:{id:blockedUser},invoice_payload:'fictional-order',currency:'XTR',total_amount:10}});
    const deniedCheckout=calls.find(call=>call.method==='answerPreCheckoutQuery' && call.params?.pre_checkout_query_id==='blocked-checkout');
    assert.equal(deniedCheckout?.params.ok,false);assert.deepEqual(await records(),beforeDenied);
    await message(710030,'/whitelist add '+blockedUser,seedUser);
    assert.equal(await setting(),null,'A permitted tester must not gain administrator commands.');
    await message(710031,'/whitelist add '+blockedUser,admin,{chat:{id:-710001,type:'group'}});
    assert.equal(await setting(),null,'Whitelist identities must never be managed or listed in group chats.');
    await message(710032,'/whitelist list');
    assert.equal(await setting(),null,'Listing seeded access must not create an override.');
    await message(710033,`/whitelist add ${blockedUser} ${otherUser}`);
    assert.deepEqual((await setting()).sort(),[seedUser,blockedUser,otherUser].map(String).sort());
    assert.equal((await api('bootstrap',blockedUser)).status,200);
    const commandRows=async()=>(await db.prepare("SELECT id,method,params FROM outbox WHERE id LIKE '710033:%' ORDER BY id").all()).results;
    const beforeReplay=await commandRows();assert.ok(beforeReplay.length);
    await message(710033,`/whitelist add ${blockedUser} ${otherUser}`);
    assert.deepEqual(await commandRows(),beforeReplay,'Telegram redelivery must not duplicate the command response.');
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM processed WHERE id=710033').first()).n,1);
    await message(710034,`/whitelist remove ${seedUser} ${blockedUser}`);
    assert.deepEqual(await setting(),[String(otherUser)]);
    assert.equal((await api('bootstrap',seedUser)).status,403);assert.equal((await api('bootstrap',blockedUser)).status,403);
    await message(710035,'/whitelist clear');assert.deepEqual(await setting(),[]);
    assert.equal((await api('bootstrap',blockedUser)).status,200,'An explicit empty override must open access even with a nonempty seed.');
    await message(710036,'/whitelist add '+blockedUser);assert.deepEqual(await setting(),[String(blockedUser)]);
    await message(710037,'/whitelist add invalid 0 9007199254740992');assert.deepEqual(await setting(),[String(blockedUser)],'Invalid input must never silently open or partially alter access.');
    await Promise.all([message(710038,'/whitelist add '+seedUser),message(710039,'/whitelist add '+otherUser)]);
    assert.deepEqual((await setting()).sort(),[seedUser,blockedUser,otherUser].map(String).sort(),'Concurrent commands must preserve both changes.');
    await message(710040,`/whitelist remove ${seedUser} ${blockedUser} ${otherUser}`);assert.deepEqual(await setting(),[]);
    assert.equal((await api('bootstrap',otherUser)).status,200,'Removing the last tester must restore the documented open mode.');
    for(const invalid of ['not-json','{}','["710101","invalid"]','["0"]','["9007199254740992"]']){
      await saveSetting(invalid);assert.equal((await api('bootstrap',seedUser)).status,403,'Malformed stored access settings must fail closed.');
      assert.equal((await api('bootstrap',admin)).status,200);
    }
    await message(710041,'/whitelist clear');assert.deepEqual(await setting(),[],'The admin must be able to recover invalid stored access.');
    // Incoming successful/refunded payment service messages remain auditable after access is revoked.
    const orderId='71000000000000000000000000000003',charge='fictional-access-charge';
    const paidEvent={...event,id:'7100000000000003',invitationMode:'tickets',starPrice:10,starPricing:'group',paymentTerms:'Fictional fixture refund terms.',guests:{[blockedUser]:{name:'Paying tester',status:'yes',participants:1,payment:{order:orderId,status:'processing'}}}};
    const order={id:orderId,event:paidEvent.id,owner:admin,title:paidEvent.title,amount:10,unitPrice:10,pricing:'group',terms:paidEvent.paymentTerms,participants:1,status:'pending',createdAt:'2026-01-01T00:00:00Z',checkoutId:'earlier-checkout'};
    await db.prepare("INSERT INTO records(kind,id,data) VALUES ('events',?,?)").bind(paidEvent.id,JSON.stringify(paidEvent)).run();
    await db.prepare("UPDATE records SET data=? WHERE kind='preferences' AND id=?").bind(JSON.stringify({starOrders:{[orderId]:order}}),String(blockedUser)).run();
    await saveSetting(JSON.stringify([String(seedUser)]));
    const payment={currency:'XTR',total_amount:10,invoice_payload:orderId,telegram_payment_charge_id:charge};
    await message(710050,undefined,blockedUser,{successful_payment:payment});
    const storedOrder=async()=>JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='preferences' AND id=?").bind(String(blockedUser)).first()).data).starOrders[orderId];
    assert.equal((await storedOrder()).status,'paid');assert.equal((await storedOrder()).charge,charge);
    await message(710050,undefined,blockedUser,{successful_payment:payment});assert.equal((await storedOrder()).status,'paid');
    await message(710051,undefined,blockedUser,{refunded_payment:payment});assert.equal((await storedOrder()).status,'refunded');
    assert.equal((await api('bootstrap',blockedUser)).status,403,'Payment bookkeeping must not grant normal app access.');
  }finally{await access.worker.dispose();}
  for(const scenario of [
    {name:'empty seed',bindings:{WHITELIST_USER_IDS:''},status:200},
    {name:'malformed seed',bindings:{WHITELIST_USER_IDS:'710101,invalid'},status:403},
    {name:'production ignores dev flag',bindings:{APP_ENV:'production',WHITELIST_USER_IDS:String(seedUser)},status:200},
    {name:'disabled dev gate',bindings:{TEST_WHITELIST_ENABLED:'false',WHITELIST_USER_IDS:String(seedUser)},status:200}
  ]){
    const test=await fixture(scenario.bindings);
    try {
      assert.equal((await test.api('bootstrap',blockedUser)).status,scenario.status,scenario.name);
      assert.equal((await test.api('bootstrap',admin)).status,200,scenario.name+' admin access');
      if(scenario.status===200){
        await test.message(710060,'/new',blockedUser);
        assert.ok(await test.db.prepare("SELECT data FROM records WHERE kind='sessions' AND id=?").bind(String(blockedUser)).first(),scenario.name+' bot access');
      }
      if(scenario.bindings.APP_ENV==='production'){
        await test.message(710061,'/whitelist add '+seedUser);
        assert.equal(await test.setting(),null,scenario.name+' must not enable whitelist administration');
      }
    }finally{await test.worker.dispose();}
  }
  const controls=await fixture({WHITELIST_USER_IDS:String(seedUser)});
  try {
    const {db,api,message,setting,calls}=controls;
    assert.equal((await api('admin/whitelist',seedUser)).status,403,'Permitted testers cannot read admin access settings.');
    const initial=await api('admin/whitelist',admin);
    assert.equal(initial.status,200);
    assert.deepEqual(await initial.json(),{supported:true,enabled:true,restricted:true,ids:[String(seedUser)],snapshotProtected:false,invalid:false});
    const change=async input=>{
      const response=await api('admin/whitelist',admin,'POST',input);
      assert.equal(response.status,200,JSON.stringify(await response.clone().json()));
      return response.json();
    };
    const initialCalls=calls.length;
    const added=await change({action:'add',ids:`${otherUser}, ${otherUser}`});
    assert.deepEqual([...added.ids].sort(),[seedUser,otherUser].map(String).sort(),'Panel additions preserve the secret seed and deduplicate IDs.');
    assert.equal(calls.length,initialCalls,'Panel edits must not send bot messages.');
    for(const input of [{action:'add',ids:'invalid'},{action:'remove',ids:otherUser},{action:'set-enabled',enabled:'false'},{action:'unknown'}]){
      assert.equal((await api('admin/whitelist',admin,'POST',input)).status,400,'Invalid access edits must be rejected.');
      assert.deepEqual((await setting()).sort(),[seedUser,otherUser].map(String).sort());
    }
    assert.equal((await change({action:'set-enabled',enabled:false})).restricted,false);
    assert.equal((await api('bootstrap',blockedUser)).status,200,'Saved off switch opens normal development without discarding its IDs.');
    await message(710080,'/new',blockedUser);
    assert.ok(await db.prepare("SELECT data FROM records WHERE kind='sessions' AND id=?").bind(String(blockedUser)).first(),'Bot messages obey the saved switch too.');
    const disabledAdd=await change({action:'add',ids:String(blockedUser)});
    assert.equal(disabledAdd.enabled,false);assert.ok(disabledAdd.ids.includes(String(blockedUser)));
    await change({action:'remove',ids:String(otherUser)});
    assert.equal((await change({action:'set-enabled',enabled:true})).restricted,true);
    assert.equal((await api('bootstrap',otherUser)).status,403);
    assert.equal((await api('bootstrap',seedUser)).status,200);
    await change({action:'remove',ids:`${seedUser} ${blockedUser}`});
    assert.equal((await api('bootstrap',otherUser)).status,200,'An empty ordinary list preserves the existing open-access rule.');
    await change({action:'add',ids:String(seedUser)});
    await db.prepare("INSERT INTO app_settings(key,value) VALUES ('production-snapshot','{}')").run();
    const copied=await (await api('admin/whitelist',admin)).json();assert.equal(copied.snapshotProtected,true);assert.equal(copied.restricted,true);
    assert.equal((await api('admin/whitelist',admin,'POST',{action:'set-enabled',enabled:false})).status,400,'Panel cannot disable production-snapshot protection.');
    const emptyCopy=await change({action:'remove',ids:String(seedUser)});assert.equal(emptyCopy.restricted,true);assert.deepEqual(emptyCopy.ids,[]);
    assert.equal((await api('bootstrap',seedUser)).status,403,'Removing the final copied-data tester keeps admin-only access.');
    assert.equal((await api('bootstrap',admin)).status,200);
  }finally{await controls.worker.dispose();}
  const productionControls=await fixture({APP_ENV:'production',WHITELIST_USER_IDS:String(seedUser)});
  try {
    assert.equal((await (await productionControls.api('admin/whitelist',admin)).json()).supported,false);
    assert.equal((await productionControls.api('admin/whitelist',admin,'POST',{action:'set-enabled',enabled:true})).status,403);
    assert.equal(await productionControls.setting(),null);
    assert.equal((await productionControls.api('bootstrap',blockedUser)).status,200,'Production access cannot be restricted by the development panel.');
  }finally{await productionControls.worker.dispose();}
  const snapshot=await fixture({TEST_WHITELIST_ENABLED:'false',WHITELIST_USER_IDS:''});
  try {
    const {worker,db,calls,api,message,setting}=snapshot;
    await db.prepare("INSERT INTO app_settings(key,value) VALUES ('production-snapshot','not-json')").run();
    const health=await (await worker.dispatchFetch('https://access.test/')).json();
    assert.equal(health.databaseRefreshProtection,1);
    assert.equal((await api('bootstrap',blockedUser)).status,403,'A production copy must stay restricted even with the dev whitelist switch disabled.');
    assert.equal((await api('bootstrap',admin)).status,200);
    await message(710070,'/whitelist add '+seedUser);
    assert.deepEqual(await setting(),[String(seedUser)]);
    assert.equal((await api('bootstrap',seedUser)).status,200);
    await message(710071,'/whitelist clear');
    assert.deepEqual(await setting(),[]);
    assert.equal((await api('bootstrap',seedUser)).status,403,'Clearing testers must not expose a production copy.');
    await message(710072,'/whitelist add '+seedUser);
    const audit={starOrders:{'snapshot-order':{id:'snapshot-order',owner:admin,title:'Copied financial audit',amount:10,status:'paid',charge:'snapshot-charge'}}};
    await db.prepare("INSERT INTO records(kind,id,data) VALUES ('preferences',?,?)").bind(String(seedUser),JSON.stringify(audit)).run();
    for(const [id,method,params] of [
      ['snapshot-foreign','sendMessage',{chat_id:blockedUser,text:'Copied recipient fixture'}],
      ['snapshot-invoice','sendInvoice',{chat_id:seedUser,title:'Blocked invoice fixture'}],
      ['snapshot-refund','refundStarPayment',{user_id:seedUser,telegram_payment_charge_id:'snapshot-charge'}],
      ['snapshot-permitted','sendMessage',{chat_id:seedUser,text:'Allowed tester fixture'}]
    ])await db.prepare('INSERT INTO outbox(id,method,params) VALUES (?,?,?)').bind(id,method,JSON.stringify(params)).run();
    await message(710073,'/whitelist list');
    for(let attempt=0;attempt<100;attempt++){
      if(!(await db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE id LIKE 'snapshot-%'").first()).n)break;
      await new Promise(resolve=>setTimeout(resolve,25));
    }
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE id LIKE 'snapshot-%'").first()).n,0);
    assert.equal(calls.some(call=>call.params?.text==='Copied recipient fixture'),false);
    assert.equal(calls.some(call=>['sendInvoice','refundStarPayment'].includes(call.method)),false);
    assert.ok(calls.some(call=>call.params?.text==='Allowed tester fixture'));
    const preserved=JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='preferences' AND id=?").bind(String(seedUser)).first()).data);
    assert.deepEqual(preserved,audit,'Suppressing copied refunds must preserve the imported payment audit.');
    assert.ok(calls.some(call=>/Only the super admin has access/.test(call.params?.text || '')),'The clear command must describe snapshot admin-only access.');
  }finally{await snapshot.worker.dispose();}
  console.log('Development access integration passed: environment isolation, empty and seeded lists, private admin commands, concurrent edits, Telegram retries, route privacy, callback and link claims, checkout denial and payment/refund audit preservation. Telegram mocked.');
}

const mf = new Miniflare(convertV4MiniflareOptions({
  workers: [{ name: 'test',
  modules: true, scriptPath: '.wrangler/build/worker.js', compatibilityDate: '2026-10-05', compatibilityFlags: ['nodejs_compat'],
  d1Databases: ['DB'], bindings: { SUPER_ADMIN_ID: '999001', BOT_USERNAME: 'XEvents_bot', APP_URL: 'https://test/app', TELEGRAM_BOT_TOKEN: 'fake', TELEGRAM_WEBHOOK_SECRET: 'test-secret' },
  serviceBindings: { ASSETS: serveAssets },
  outboundService: async request => {
    if(request.method==='POST' && request.headers.get('Content-Type')?.includes('application/json'))telegramCalls.push({method:new URL(request.url).pathname.split('/').at(-1),params:await request.clone().json()});
    if (request.url.includes('/file/bot')) return new Response(new Uint8Array([255,216,255]), { headers: { 'Content-Type':'image/jpeg' } });
    return new Response(JSON.stringify({ ok: true, result: request.url.endsWith('/sendPhoto') ? { photo:[{file_id:'test-banner'}] } : request.url.endsWith('/getFile') ? {file_path:'photos/banner.jpg'} : {} }), { headers: { 'Content-Type': 'application/json' } });
  }
  }]
}));
try {
  const db = await mf.getD1Database('DB');
  const schema = await readFile('migrations/0001_initial.sql', 'utf8');
  // Keep the trigger body together; D1 exec accepts one statement per line.
  await db.exec(schema.replace(/\n/g, ' '));
  await db.exec(await readFile('migrations/0002_delivery_lease.sql', 'utf8'));
  await db.exec(await readFile('migrations/0003_mini_app.sql', 'utf8'));
  assert.equal((await mf.dispatchFetch('https://test/')).status, 200);
  const appPage=await mf.dispatchFetch('https://test/app');
  const appHtml=await appPage.text();
  assert.equal(appPage.status,200);assert.match(appHtml,/id="event-end-dialog"/);
  assert.match(appHtml,/id="telegram-bot-link"[^>]*href="https:\/\/t\.me\/XEvents_bot"/);
  // A separate Worker must use its own bot even before Telegram authentication.
  const development = new Miniflare(convertV4MiniflareOptions({ workers: [{
    name:'development-links', modules:true, scriptPath:'.wrangler/build/worker.js', compatibilityDate:'2026-10-05', compatibilityFlags:['nodejs_compat'],
    bindings:{BOT_USERNAME:'fictionalDevelopmentBot',APP_URL:'https://development.test/app'},
    serviceBindings:{ASSETS:serveAssets},
    outboundService:async()=>{throw new Error('Development link checks must not make outbound requests.');}
  }] }));
  try {
    const validators={'If-None-Match':'"fixture-index"','If-Modified-Since':'Thu, 01 Oct 2026 00:00:00 GMT'};
    assert.equal((await serveAssets(new Request('https://assets.test/',{headers:validators}))).status,304);
    let developmentBotLink;
    for(const path of ['/app','/app/']) {
      const page=await development.dispatchFetch('https://development.test'+path,{headers:validators});
      assert.equal(page.status,200);
      assert.equal(page.headers.get('ETag'),null);assert.equal(page.headers.get('Last-Modified'),null);
      for(const name of ['Content-Type','Cache-Control','X-Content-Type-Options','Referrer-Policy','Content-Security-Policy'])assert.equal(page.headers.get(name),appPage.headers.get(name));
      const html=await page.text();
      developmentBotLink=html.match(/id="telegram-bot-link"[^>]*href="([^"]+)"/)?.[1];
      assert.equal(developmentBotLink,'https://t.me/fictionalDevelopmentBot');
      assert.doesNotMatch(html,/https:\/\/t\.me\/XEvents_bot/);
    }
    const module=await development.dispatchFetch('https://development.test/app.js');
    assert.equal(module.status,200);
    const source=await module.text();
    assert.doesNotMatch(source,/https:\/\/t\.me\/XEvents_bot/);
    const fallback=source.match(/^if \(!initData\) \{\r?\n([\s\S]*?)\r?\n\} else \{/m)?.[1];
    assert.ok(fallback,'The unauthenticated launcher must remain available.');
    const launched=[],buttons=[],nodes=new Map();
    const node=id=>{if(!nodes.has(id))nodes.set(id,{replaceChildren(){},getAttribute:()=>developmentBotLink});return nodes.get(id);};
    const recoveryHelper=source.match(/^function loginRecoveryLink.*$/m)?.[0];assert.ok(recoveryHelper);
    const destination=source.match(/^const launchGallery = ([\s\S]*?);$/m)?.[0];assert.ok(destination);
    const runFallback=new Function('$','notice','element','action','tg','window','options','deviceZone','query','initData','location',destination+'\n'+recoveryHelper+'\n'+fallback);
    const launch=(album='',start='')=>runFallback(node,()=>{},()=>({append:button=>buttons.push(button)}),(label,onclick)=>({label,onclick}),{openTelegramLink:url=>launched.push(url)},{},()=>{},'UTC',new URLSearchParams(album?'gallery='+album:''),'',{hash:start?'#tgWebAppStartParam='+start:''});
    launch();assert.equal(buttons.length,1);assert.equal(buttons[0].label,'App');buttons[0].onclick();
    assert.deepEqual(launched,['https://t.me/fictionalDevelopmentBot?start=app']);
    buttons.length=0;launch('0123456789abcdef');assert.equal(buttons[0].label,'Open event media');buttons[0].onclick();assert.equal(launched.at(-1),'https://t.me/fictionalDevelopmentBot?start=albumapp_0123456789abcdef');
    buttons.length=0;launch('','gallery_abcdef0123456789');assert.equal(buttons[0].label,'Open event media');buttons[0].onclick();assert.equal(launched.at(-1),'https://t.me/fictionalDevelopmentBot?start=albumapp_abcdef0123456789');
    developmentBotLink='https://t.me/';buttons.length=0;
    launch();assert.equal(buttons.length,0,'The unconfigured static page must not send guests to another bot.');
  } finally { await development.dispose(); }
  const appModule=await mf.dispatchFetch('https://test/app.js');
  assert.equal(appModule.status,200);
  const imports=[...(await appModule.text()).matchAll(/import\s+.*?from\s+['"]\.\/([^'"]+)['"]/g)].map(match=>match[1]);
  assert.ok(imports.includes('event-actions.js'));
  for(const file of imports){
    const asset=await mf.dispatchFetch('https://test/'+file);
    assert.equal(asset.status,200,file+' must be served by the Worker');
    assert.match(asset.headers.get('Content-Type'),/javascript/);
    assert.equal(asset.headers.get('Cache-Control'),'no-cache');
    assert.equal(await asset.text(),await readFile('public/'+file,'utf8'));
  }
  assert.equal((await mf.dispatchFetch('https://test/telegram', { method: 'POST', body: '{}' })).status, 401);
  async function telegramUpdate(body){
    for(let attempt=0;attempt<12;attempt++){
      const response=await mf.dispatchFetch('https://test/telegram',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':'test-secret'},body:JSON.stringify(body)});
      const text=await response.text();
      // Telegram redelivers the same update when concurrent writes encounter the D1 lease.
      if(response.status===503 && attempt<11){await new Promise(resolve=>setTimeout(resolve,Math.min(25*(attempt+1),200)));continue;}
      assert.equal(response.status,200,text);return;
    }
  }
  async function message(update_id, text, uid = 123, extra = {}) {
    await telegramUpdate({ update_id, message: { from: { id: uid, first_name: 'Tester' }, chat: { id: uid, type: 'private' }, text, ...extra } });
  }
  async function callback(update_id, data, uid = 123) {
    await telegramUpdate({ update_id, callback_query: { id: String(update_id), from: { id: uid, first_name: 'Tester' }, data } });
  }
  const texts = ['/new', 'Cloud event', 'Tomorrow 6pm Sydney', 'Park', '/skip', 'Dietary needs?'];
  for (const [i, text] of texts.entries()) await message(i + 1, text);
  const creationToken = JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='sessions' AND id='123'").first()).data).token;
  await callback(1001, `pd:${creationToken}`);
  const event = await db.prepare("SELECT data FROM records WHERE kind='events'").first();
  assert.equal(JSON.parse(event.data).title, 'Cloud event');
  await message(6, 'Dietary needs?');
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM records WHERE kind='events'").first()).n, 1);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM processed').first()).n, 7);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM lease').first()).n, 0);
  const initData = uid => {
    const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now()/1000)), user: JSON.stringify({ id: uid, first_name: 'Tester' }), query_id: 'query' });
    const data = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k,v]) => `${k}=${v}`).join('\n');
    const key = createHmac('sha256', 'WebAppData').update('fake').digest();
    params.set('hash', createHmac('sha256', key).update(data).digest('hex')); return params.toString();
  };
  async function api(path, input, uid = 123) {
    const response = await mf.dispatchFetch('https://test/api/' + path, { method: input ? 'POST' : 'GET', headers: { Authorization: 'tma ' + initData(uid), 'Content-Type': 'application/json' }, ...(input ? { body: JSON.stringify(input) } : {}) });
    return { status: response.status, data: await response.json() };
  }
  assert.equal((await mf.dispatchFetch('https://test/api/bootstrap')).status, 401);
  assert.equal((await api('admin/overview',null,123)).status,403);
  assert.equal((await api('bootstrap')).data.user.isSuperAdmin,false);
  assert.equal((await api('bootstrap',null,999001)).data.user.isSuperAdmin,true);
  assert.equal((await api('bootstrap')).data.events.length, 1);
  assert.equal((await api('bootstrap', null, 456)).data.events.length, 0);
  assert.equal((await api('preferences', { timezone: 'America/New_York' })).status, 200);
  // Approval, RSVP and reminder fixtures must stay upcoming as the calendar advances.
  const fixtureYear=new Date().getUTCFullYear()+2;
  const fixtureDate=day=>`${fixtureYear}-10-${day}`;
  const input = { askPhone:true,askComments:true,invitationMode:'legacy',title: 'Mini app event', location: 'Cafe', description: '', questions: 'Diet?', date: fixtureDate(24), time: '18:00', timezone: 'Australia/Sydney', requestId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' };
  const made = await api('events', input); assert.equal(made.status, 200); assert.equal(made.data.event.startsAt, `${fixtureDate(24)}T07:00:00Z`);
  assert.equal(made.data.event.qrEnabled,false);assert.equal(made.data.event.questions,undefined);
  assert.equal((await api('events', input)).data.event.id, made.data.event.id);
  assert.equal((await api('bootstrap')).data.events.length, 2);
  assert.equal((await api('bootstrap')).data.preference.timezone, 'America/New_York');
  const path = `events/${made.data.event.id}/schedule`;
  assert.equal((await api(path, { ...input, time: '19:00' }, 456)).status, 400);
  assert.equal((await api(path, { ...input, time: '19:00' })).data.event.startsAt, `${fixtureDate(24)}T08:00:00Z`);
  assert.equal((await api('preview', { date: '2026-10-04', time: '02:30', timezone: 'Australia/Sydney' })).status, 400);
  await message(7, '/new'); await message(8, 'Picker event'); await message(9, '🗓 Pick date & time');
  const bootstrap = (await api('bootstrap')).data;
  assert.ok(bootstrap.session.token);
  assert.equal((await api('picker', { ...input, sessionToken: 'wrong' })).status, 400);
  assert.equal((await api('picker', { ...input, sessionToken: bootstrap.session.token })).status, 200);
  const session = JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='sessions' AND id='123'").first()).data);
  assert.equal(session.step, 'location'); assert.equal(session.draft.startsAt, `${fixtureDate(24)}T07:00:00Z`);
  assert.equal((await api('picker', { ...input, sessionToken: bootstrap.session.token })).status, 400);
  await message(10, 'Park'); await message(11, '/skip'); await message(12, '/skip');
  const deadlineSession = (await api('bootstrap')).data.session;
  assert.equal((await api('draft-deadline', { date: fixtureDate(20), time: '12:00', timezone: 'Australia/Sydney', sessionToken: deadlineSession.token })).status, 200);
  await callback(1002, `pd:${deadlineSession.token}`);
  assert.equal((await api('bootstrap')).data.events.find(e => e.title === 'Picker event').startsAt, `${fixtureDate(24)}T07:00:00Z`);
  const privateInput = { ...input, requestId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', title: 'Approval event', location: 'SECRET LOCATION', questions: '', requireApproval: true, hideLocation: true, ticketInfo: 'SECRET TICKET', deadlineDate: fixtureDate(20), deadlineTime: '12:00', permissions: { guestList: false, uploadMedia: false, viewMedia: false } };
  const privateMade = await api('events', privateInput); assert.equal(privateMade.status, 200);
  const privateId = privateMade.data.event.id;
  assert.equal((await api('events', { ...privateInput, requestId: 'cccccccc-cccc-cccc-cccccccccccc', deadlineDate: fixtureDate(25) })).status, 400);
  await message(20, `/start e_${privateId}`, 456);
  let guestView = (await api('bootstrap', null, 456)).data.events[0];
  assert.equal(guestView.location, null); assert.equal(guestView.counts, null); assert.equal(guestView.ticket, null);
  assert.doesNotMatch(JSON.stringify(guestView), /SECRET/);
  await callback(21, `r:${privateId}:yes`, 456);
  await message(22, 'Guest', 456); await message(23, '/skip', 456); await message(24, '/skip', 456);
  guestView = (await api('bootstrap', null, 456)).data.events[0]; assert.equal(guestView.approval, 'pending'); assert.equal(guestView.location, null);
  await callback(25, `approve:${privateId}:456`, 456); assert.equal((await api('bootstrap', null, 456)).data.events[0].approval, 'pending');
  await db.prepare("UPDATE records SET data=json_set(data,'$.responseDeadline','2020-01-01T00:00:00Z') WHERE kind='events' AND id=?").bind(privateId).run();
  await callback(26, `r:${privateId}:no`, 456); assert.equal((await api('bootstrap', null, 456)).data.events[0].status, 'yes');
  await callback(27, `approve:${privateId}:456`);
  guestView = (await api('bootstrap', null, 456)).data.events[0]; assert.equal(guestView.approval, 'approved'); assert.equal(guestView.location, 'SECRET LOCATION'); assert.equal(guestView.ticket.info, 'SECRET TICKET'); assert.equal(guestView.ticket.code,undefined);
  assert.equal((await api('bootstrap')).data.events.find(e => e.id === privateId).counts.yes, 1);
  assert.equal((await api('bootstrap', null, 789)).data.events.length, 0);
  assert.equal((await api(`events/${privateId}/reminder`, {minutes:60},456)).status,200);
  assert.equal((await api('bootstrap',null,456)).data.events[0].reminder,60);
  assert.equal((await api(`events/${privateId}/reminder`, {minutes:60},789)).status,400);
  assert.equal((await api(`events/${privateId}/reminder`, {minutes:0},456)).status,200);
  const form=new FormData(); form.set('photo',new File([new Uint8Array([255,216,255])],'banner.jpg',{type:'image/jpeg'}));
  const uploadRequest=new Request('https://test/upload',{method:'POST',body:form});
  const uploadBytes=await uploadRequest.arrayBuffer(); const uploadType=uploadRequest.headers.get('Content-Type');
  assert.equal((await mf.dispatchFetch(`https://test/api/events/${privateId}/banner`,{method:'POST',headers:{Authorization:'tma '+initData(456),'Content-Type':uploadType},body:uploadBytes})).status,403);
  const uploaded=await mf.dispatchFetch(`https://test/api/events/${privateId}/banner`,{method:'POST',headers:{Authorization:'tma '+initData(123),'Content-Type':uploadType},body:uploadBytes});
  assert.equal(uploaded.status,200); assert.equal((await uploaded.json()).event.hasBanner,true);
  assert.equal((await mf.dispatchFetch(`https://test/api/events/${privateId}/banner`,{headers:{Authorization:'tma '+initData(789)}})).status,403);
  const image=await mf.dispatchFetch(`https://test/api/events/${privateId}/banner`,{headers:{Authorization:'tma '+initData(456)}});
  assert.equal(image.status,200); assert.equal(image.headers.get('Content-Type'),'image/jpeg'); assert.equal((await image.arrayBuffer()).byteLength,3);
  const overview=await api('admin/overview',null,999001);
  assert.equal(overview.status,200);
  assert.equal(overview.data.events.length,(await api('bootstrap')).data.events.length);
  assert.equal(overview.data.events.find(e=>e.id===privateId).location,'SECRET LOCATION');
  assert.equal(overview.data.events.find(e=>e.id===privateId).guests[0].id,456);
  assert.ok(overview.data.users.some(u=>u.id===123 && u.organised.includes(privateId)));
  assert.ok(overview.data.users.some(u=>u.id===456 && u.invited.includes(privateId)));
  assert.ok(overview.data.users.some(u=>u.id===999001 && u.firstName==='Tester'));
  assert.doesNotMatch(JSON.stringify(overview.data),/sessionToken|test-secret|test-banner|query_id/);
  assert.equal((await api('admin/overview',null,456)).status,403);
  assert.equal((await api('admin/overview',{id:999001},456)).status,403);
  const disposable=await api('events',{...input,requestId:'dddddddd-dddd-dddd-dddd-dddddddddddd',defaultReminder:240});
  const disposableId=disposable.data.event.id; assert.equal(disposable.data.event.defaultReminder,240);
  assert.equal((await api(`events/${disposableId}/cancel`,{confirm:true},456)).status,400);
  assert.equal((await api(`events/${disposableId}/delete`,{confirm:false})).status,400);
  assert.equal((await api(`events/${disposableId}/cancel`,{confirm:true})).status,200);
  assert.equal((await api('bootstrap')).data.events.find(e=>e.id===disposableId).cancelled,true);
  assert.equal((await api(`events/${disposableId}/delete`,{confirm:true})).status,200);
  assert.ok(!(await api('bootstrap')).data.events.some(e=>e.id===disposableId));
  const albumMade=await api('collections',{title:'Fictional disposable album',requestId:'12121212-1212-4212-8212-121212121212'});
  assert.equal(albumMade.status,200);
  assert.ok(Number.isFinite(Date.parse(albumMade.data.event.createdAt)));
  assert.equal(albumMade.data.event.mediaUpdatedAt,albumMade.data.event.createdAt,'New albums begin with their creation timestamp.');
  const albumId=albumMade.data.event.id;
  assert.equal((await api(`collections/${albumId}/members`,null,456)).status,403);
  await message(82100,'/start '+new URL(albumMade.data.event.photoLinks.viewer).searchParams.get('start'),456);
  await message(82101,'/start '+new URL(albumMade.data.event.photoLinks.contributor).searchParams.get('start'),789);
  assert.equal((await api('bootstrap',null,456)).data.events.find(e=>e.id===albumId)?.mediaRole,'viewer','Opened viewer albums remain in My stuff.');
  assert.equal((await api('bootstrap',null,789)).data.events.find(e=>e.id===albumId)?.mediaRole,'contributor');
  await message(82102,'/start '+new URL(albumMade.data.event.photoLinks.viewer).searchParams.get('start'),789);
  assert.equal((await api('bootstrap',null,789)).data.events.find(e=>e.id===albumId)?.mediaRole,'contributor','Opening the viewer link does not downgrade contributor access.');
  assert.equal((await api(`collections/${albumId}/leave`,{confirm:true})).status,400,'Owners cannot leave their own album.');
  assert.equal((await api(`collections/${albumId}/leave`,{confirm:false},456)).status,400);
  assert.equal((await api(`collections/${albumId}/leave`,{confirm:true},456)).status,200);
  assert.ok(!(await api('bootstrap',null,456)).data.events.some(e=>e.id===albumId));
  assert.equal((await api(`events/${albumId}/gallery`,null,456)).status,403,'Leaving revokes gallery access.');
  await message(82103,'/start '+new URL(albumMade.data.event.photoLinks.viewer).searchParams.get('start'),456);
  assert.ok((await api('bootstrap',null,456)).data.events.some(e=>e.id===albumId),'Valid sharing links allow rejoining.');
  const albumMembers=await api(`collections/${albumId}/members`);
  assert.equal(albumMembers.status,200);
  assert.deepEqual(albumMembers.data.members.map(member=>member.role).sort(),['contributor','viewer']);
  assert.ok(albumMembers.data.members.every(member=>typeof member.name==='string' && Object.keys(member).sort().join(',')==='name,role'));
  assert.equal((await api(`collections/${albumId}/members`,null,456)).status,403);
  assert.equal((await api(`collections/${albumId}/members`,null,789)).status,403);
  assert.equal((await api(`collections/${albumId}/access`,{action:'disable',confirm:true,version:0},456)).status,400);
  assert.equal((await api(`collections/${albumId}/access`,{action:'disable',confirm:false,version:0})).status,400);
  assert.equal((await api(`collections/${albumId}/access`,{action:'disable',confirm:true,version:99})).status,400);
  await callback(82110,`media-add:${albumId}`,789);
  const privateAlbum=await api(`collections/${albumId}/access`,{action:'disable',confirm:true,version:0});
  assert.equal(privateAlbum.status,200);assert.equal(privateAlbum.data.event.sharingDisabled,true);assert.equal(privateAlbum.data.event.photoLinks,null);
  assert.equal((await api(`events/${albumId}/gallery`,null,456)).status,403);assert.equal((await api(`events/${albumId}/gallery`,null,789)).status,403);
  assert.equal((await api(`events/${albumId}`,null,456)).status,403);
  assert.equal((await api(`events/${albumId}/banner`,null,456)).status,403);
  assert.equal((await api(`collections/${albumId}/settings`,{showUploaders:true},456)).status,403,'Private mode protects non-media album APIs too.');
  assert.equal((await api(`events/${albumId}/gallery`)).status,200,'The creator retains their private gallery.');
  assert.equal((await api(`events/${albumId}/upload-qr`)).status,400);
  assert.ok(!(await api('bootstrap',null,456)).data.events.some(e=>e.id===albumId));
  assert.equal((await api(`collections/${albumId}/members`)).data.members.length,0);
  const freshAlbum=await api(`collections/${albumId}/access`,{action:'regenerate',confirm:true,version:1});
  assert.equal(freshAlbum.status,200);assert.equal(freshAlbum.data.event.sharingDisabled,false);
  assert.notEqual(freshAlbum.data.event.photoLinks.viewer,albumMade.data.event.photoLinks.viewer);
  assert.notEqual(freshAlbum.data.event.photoLinks.contributor,albumMade.data.event.photoLinks.contributor);
  assert.equal((await api(`collections/${albumId}/access`,{action:'regenerate',confirm:true,version:1})).status,400,'Stale retries cannot rotate links twice.');
  await message(82111,'/start '+new URL(albumMade.data.event.photoLinks.viewer).searchParams.get('start'),456);
  await message(82112,'/start '+new URL(albumMade.data.event.photoLinks.contributor).searchParams.get('start'),789);
  assert.ok(!(await api('bootstrap',null,456)).data.events.some(e=>e.id===albumId));
  await message(82113,undefined,789,{document:{file_id:'fictional-revoked-upload',file_size:10}});
  assert.equal((await api(`events/${albumId}/gallery`)).data.media.length,0,'Revoked upload sessions cannot accept files.');
  await message(82114,'/start '+new URL(freshAlbum.data.event.photoLinks.viewer).searchParams.get('start'),456);
  assert.equal((await api('bootstrap',null,456)).data.events.find(e=>e.id===albumId)?.mediaRole,'viewer');
  assert.equal((await api(`events/${albumId}/delete`,{confirm:true},456)).status,400,'A non-owner cannot delete an album.');
  assert.equal((await api(`events/${albumId}/delete`,{confirm:false})).status,400,'Album deletion needs explicit confirmation.');
  assert.equal((await api(`events/${albumId}/cancel`,{confirm:true})).status,400,'Albums do not use event cancellation.');
  assert.ok((await api('bootstrap')).data.events.some(e=>e.id===albumId));
  assert.equal((await api(`events/${albumId}/delete`,{confirm:true})).status,200);
  assert.ok(!(await api('bootstrap')).data.events.some(e=>e.id===albumId));
  assert.equal((await api(`events/${albumId}/gallery`)).status,403,'Deleted albums cannot be viewed.');
  const leaveMade=await api('events',{...input,requestId:'34343434-3434-4434-8434-343434343434',askComments:false});
  const leaveId=leaveMade.data.event.id;
  await message(82104,'/start e_'+leaveId,456);
  assert.equal((await api(`events/${leaveId}/leave`,{confirm:true,notify:false})).status,400,'The owner cannot remove an invite as a guest.');
  assert.equal((await api(`events/${leaveId}/leave`,{confirm:true,notify:false},456)).status,200);
  assert.ok(!(await api('bootstrap',null,456)).data.events.some(e=>e.id===leaveId));
  const keptInvite=await api(`events/${leaveId}`,null,456);assert.equal(keptInvite.status,200);assert.equal(keptInvite.data.event.status,'later','Hiding keeps the saved invitation response.');
  await message(82105,'/start e_'+leaveId,456);
  assert.ok((await api('bootstrap',null,456)).data.events.some(e=>e.id===leaveId));
  assert.equal((await api(`events/${leaveId}/leave`,{confirm:true,notify:true,version:99},456)).status,400);
  assert.equal((await api(`events/${leaveId}/leave`,{confirm:true,notify:true,version:0},456)).status,200);
  assert.equal((await api(`events/${leaveId}`,null,456)).data.event.status,'no');
  const durationMade=await api('events',{...input,requestId:'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',endMode:'duration',durationMinutes:180});
  assert.equal(durationMade.data.event.endsAt,`${fixtureDate(24)}T10:00:00Z`);
  const durationPath=`events/${durationMade.data.event.id}/schedule`;
  const changed=await api(durationPath,{...input,time:'19:00'}); assert.equal(changed.data.event.endsAt,`${fixtureDate(24)}T11:00:00Z`);
  assert.equal((await api(durationPath,{...input,endMode:'finish',endDate:fixtureDate(24),endTime:'17:00'})).status,400);
  const finished=await api(durationPath,{...input,endMode:'finish',endDate:fixtureDate(25),endTime:'01:00'});
  assert.equal(finished.data.event.endsAt,`${fixtureDate(24)}T14:00:00Z`);
  assert.equal((await api(durationPath,{...input,endMode:'none'})).data.event.endsAt,null);
  const galleryMade=await api('events',{...input,qrEnabled:true,requestId:'ffffffff-ffff-ffff-ffff-ffffffffffff',allowLinkUploads:true,permissions:{uploadMedia:true,viewMedia:true}});
  const galleryId=galleryMade.data.event.id;
  assert.match(galleryMade.data.event.uploadLink,/https:\/\/t.me\/XEvents_bot\?start=u_[a-f0-9]{32}/);
  const qr=await api(`events/${galleryId}/upload-qr`);assert.equal(qr.status,200);assert.match(qr.data.image,/^data:image\/gif;base64,/);assert.equal(qr.data.link,galleryMade.data.event.uploadLink);
  assert.equal((await api(`events/${galleryId}/gallery`,null,789)).status,403);
  await message(2000,'/start '+new URL(qr.data.link).searchParams.get('start'),789);
  await callback(2010,`media-add:${galleryId}`,789);
  await message(2001,undefined,789,{photo:[{file_id:'public-image',file_size:3}]});
  const storedGallery=JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='events' AND id=?").bind(galleryId).first()).data);
  assert.equal(storedGallery.media.length,1);assert.equal(storedGallery.guests[789],undefined);
  assert.equal((await api(`events/${galleryId}/gallery`,null,789)).status,200);
  assert.equal((await api('preferences',{timezone:'UTC'},789)).status,200);
  assert.equal((await api(`events/${galleryId}/gallery`,null,789)).status,200);
  assert.doesNotMatch(JSON.stringify((await api('bootstrap',null,789)).data.preference),/mediaAccess/);
  await message(2002,`/start e_${galleryId}`,456);
  const gallery=await api(`events/${galleryId}/gallery`,null,456);assert.equal(gallery.status,200);assert.equal(gallery.data.media.length,1);assert.doesNotMatch(JSON.stringify(gallery.data),/public-image|uploadToken/);
  const mediaId=gallery.data.media[0].id;
  const file=await mf.dispatchFetch(`https://test/api/events/${galleryId}/media/${mediaId}`,{headers:{Authorization:'tma '+initData(456)}});assert.equal(file.status,200);
  assert.equal((await api(`events/${galleryId}/media/${mediaId}/send`,{},456)).status,200);
  assert.equal((await api(`events/${galleryId}/upload-qr`,null,456)).status,403);
  await callback(2003,`toggle:${galleryId}:viewMedia`);
  assert.equal((await api(`events/${galleryId}/gallery`,null,456)).status,403);
  await callback(2004,`toggle:${galleryId}:allowLinkUploads`);
  assert.equal((await api(`events/${galleryId}/gallery`,null,789)).status,403);
  await message(2005,undefined,789,{photo:[{file_id:'disabled-image'}]});
  assert.equal(JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='events' AND id=?").bind(galleryId).first()).data).media.length,1);
  const publicInput={...input,date:'2099-10-24',title:'Explore Sydney',isPublic:true,location:'EXPLORE PRIVATE LOCATION',requireApproval:true,ticketInfo:'EXPLORE PRIVATE TICKET',requestId:'11111111-1111-1111-1111-111111111111'};
  const publicEvent=await api('events',publicInput);assert.equal(publicEvent.status,200);assert.equal(publicEvent.data.event.isPublic,true);
  const publicId=publicEvent.data.event.id;
  const privateEvent=await api('events',{...publicInput,title:'PRIVATE TITLE',isPublic:false,requestId:'22222222-2222-2222-2222-222222222222'});assert.equal(privateEvent.status,200);
  const otherZone=await api('events',{...publicInput,timezone:'Europe/London',title:'Explore London',requestId:'33333333-3333-3333-3333-333333333333'});assert.equal(otherZone.status,200);
  const explore=await api('explore?timezone=Australia%2FSydney',null,789);assert.equal(explore.status,200);assert.ok(explore.data.events.some(e=>e.id===publicId));
  assert.doesNotMatch(JSON.stringify(explore.data),/PRIVATE TITLE|EXPLORE PRIVATE|Explore London|ticketInfo|uploadToken|guests/);
  assert.equal((await api('explore?timezone=Invalid')).status,400);
  await api(`events/${publicId}/schedule`,{...publicInput,isPublic:false});assert.ok(!(await api('explore?timezone=Australia%2FSydney')).data.events.some(e=>e.id===publicId));
  await api(`events/${publicId}/schedule`,{...publicInput,isPublic:true});await api(`events/${publicId}/cancel`,{confirm:true});assert.ok(!(await api('explore?timezone=Australia%2FSydney')).data.events.some(e=>e.id===publicId));
  const groupEvent = await api('events', {...input, date:'2099-10-24', askParticipantCount:true, requireApproval:false, requestId:'44444444-4444-4444-4444-444444444444'});
  assert.equal(groupEvent.status,200); assert.equal(groupEvent.data.event.askParticipantCount,true);
  const groupId=groupEvent.data.event.id;
  assert.equal((await api(`events/${groupId}/schedule`, {...input, date:'2099-10-24', askParticipantCount:'yes'})).status,400);
  await message(3000,`/start e_${groupId}`,456); await callback(3001,`r:${groupId}:yes`,456);
  await message(3002,'Group guest',456); await message(3003,'4',456);
  for (let i=0;i<4;i++) await message(3004+i,'/skip',456);
  const groupStored=JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='events' AND id=?").bind(groupId).first()).data);
  assert.equal(groupStored.guests[456].participants,4); assert.equal(groupStored.guests[456].status,'yes');
  const hostGroup=(await api('bootstrap')).data.events.find(e=>e.id===groupId);
  assert.equal(hostGroup.counts.yes,1); assert.equal(hostGroup.counts.participants,4);
  assert.equal((await api('bootstrap',null,456)).data.events.find(e=>e.id===groupId).participants,4);
  const disabledGroup=await api(`events/${groupId}/schedule`, {...input,date:'2099-10-24',askParticipantCount:false});
  assert.equal(disabledGroup.status,200); assert.equal(disabledGroup.data.event.counts.participants,1);
  const ownerPricing={defaultStarPrice:50,defaultStarPricing:'person'};
  assert.equal((await api('admin/pricing',ownerPricing,123)).status,403);
  assert.equal((await api('admin/pricing',{...ownerPricing,defaultStarPrice:-1},999001)).status,400);
  assert.equal((await api('admin/pricing',ownerPricing,999001)).status,200);
  assert.equal((await api('admin/overview',null,999001)).data.pricing.defaultStarPrice,50);
  await db.prepare("INSERT INTO app_settings(key,value) VALUES ('online-currency-rates',?)").bind(JSON.stringify({rates:{AUD:0.0195},dates:{AUD:new Date().toISOString().slice(0,10)},retrievedAt:new Date().toISOString(),basis:'organiser-reward'})).run();
  const pricedBootstrap=(await api('bootstrap')).data;
  assert.equal(pricedBootstrap.pricing.rates.AUD,0.0195);
  assert.equal(pricedBootstrap.pricing.basis,'organiser-reward');
  await api('preferences',{timezone:'Australia/Sydney',currency:''},456);
  assert.equal((await api('bootstrap',null,456)).data.localCurrency,'AUD');
  await api('preferences',{timezone:'Asia/Dubai',currency:'AED'},456);
  assert.equal((await api('bootstrap',null,456)).data.localCurrency,'AED');
  assert.equal((await api('preferences',{timezone:'UTC',currency:'INVALID'},456)).status,400);
  const starsInput={...input,date:'2099-10-24',starPrice:20,starPricing:'person',paymentTerms:'Online workshop. Full refund on cancellation. Contact the organiser for other requests.',askParticipantCount:true,requireApproval:true,requestId:'55555555-5555-5555-5555-555555555555'};
  assert.equal((await api('events',starsInput,123)).status,200);
  assert.equal((await api('events',{...starsInput,starPrice:1.5},999001)).status,400);
  const starsEvent=await api('events',starsInput,999001);assert.equal(starsEvent.status,200);
  const starsId=starsEvent.data.event.id;
  await message(4000,`/start e_${starsId}`,456);await callback(4001,`r:${starsId}:yes`,456);
  await message(4002,'Stars guest',456);await message(4003,'2',456);for(let i=0;i<4;i++)await message(4004+i,'/skip',456);
  await callback(4010,`approve:${starsId}:456`,999001);
  await callback(4011,`star-pay:${starsId}`,456);
  const pref=JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='preferences' AND id='456'").first()).data);
  const starOrder=Object.values(pref.starOrders).find(o=>o.event===starsId);assert.equal(starOrder.amount,40);
  const checkoutUpdate={update_id:4012,pre_checkout_query:{id:'stars-checkout',from:{id:456},invoice_payload:starOrder.id,currency:'XTR',total_amount:40}};
  const checkoutRequest=()=>mf.dispatchFetch('https://test/telegram',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':'test-secret'},body:JSON.stringify(checkoutUpdate)});
  assert.equal((await checkoutRequest()).status,200);assert.equal((await checkoutRequest()).status,200);
  assert.ok(telegramCalls.some(c=>c.method==='answerPreCheckoutQuery' && c.params.ok===true));
  assert.equal((await api('bootstrap',null,456)).data.events.find(e=>e.id===starsId).ticket,null);
  const payment={currency:'XTR',total_amount:40,invoice_payload:starOrder.id,telegram_payment_charge_id:'integration-charge'};
  await message(4013,undefined,456,{successful_payment:payment});await message(4013,undefined,456,{successful_payment:payment});
  const paidEvent=(await api('bootstrap',null,456)).data.events.find(e=>e.id===starsId);
  assert.equal(paidEvent.paymentStatus,'paid');assert.ok(paidEvent.ticket);assert.equal(paidEvent.location,input.location);
  assert.doesNotMatch(JSON.stringify((await api('bootstrap',null,456)).data),/integration-charge|starOrders|checkoutId/);
  assert.equal((await api(`events/${starsId}/schedule`,{...starsInput,starPrice:30},999001)).status,400);
  await api(`events/${starsId}/delete`,{confirm:true},999001);
  const durablePref=JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='preferences' AND id='456'").first()).data);
  assert.ok(['refund_pending','refunded'].includes(durablePref.starOrders[starOrder.id].status));
  assert.equal((await db.prepare("SELECT data FROM records WHERE kind='events' AND id=?").bind(starsId).first()),null);
  const ticketInput={...input,qrEnabled:true,title:'Ticket workflow',date:'2099-10-24',requestId:'66666666-6666-6666-6666-666666666666',requireApproval:true};delete ticketInput.invitationMode;
  const ticketEvent=await api('events',ticketInput);assert.equal(ticketEvent.status,200);assert.equal(ticketEvent.data.event.invitationMode,'tickets');assert.equal(ticketEvent.data.event.oneTimeInvite,false);
  const ticketId=ticketEvent.data.event.id;
  await message(5000,`/start e_${ticketId}`,456);await callback(5001,`book:${ticketId}`,456);await message(5002,'Ticket Guest',456);await message(5003,'/skip',456);await message(5004,'/skip',456);
  assert.equal((await api(`events/${ticketId}`,null,456)).data.event.approval,'pending');
  assert.equal((await api(`events/${ticketId}/ticket`,{},456)).status,400);
  await callback(5005,`approve:${ticketId}:456`);
  const ticketStored=async()=>JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='events' AND id=?").bind(ticketId).first()).data);
  assert.equal((await ticketStored()).guests[456].ticketCode,undefined,'Approval must not generate a short check-in code.');
  const unopenedTicketState=await ticketStored();
  unopenedTicketState.guests[457]={name:'Unopened legacy booking',status:'yes',approval:'approved'};
  await db.prepare("UPDATE records SET data=? WHERE kind='events' AND id=?").bind(JSON.stringify(unopenedTicketState),ticketId).run();
  // Request near a minute boundary only after the next minute starts, keeping the
  // integration independent of wall-clock timing. No live event or bot is used.
  const currentTicket=async()=>{
    let result=await api(`events/${ticketId}/ticket`,{},456);
    assert.equal(result.status,200,JSON.stringify(result.data));
    const left=Date.parse(result.data.ticket.codeExpiresAt)-Date.now();
    if(left<2500){await new Promise(resolve=>setTimeout(resolve,Math.max(0,left)+50));result=await api(`events/${ticketId}/ticket`,{},456);assert.equal(result.status,200);}
    return result;
  };
  const qrTicket=await currentTicket();assert.match(qrTicket.data.ticket.image,/^data:image\/gif;base64,/);assert.match(qrTicket.data.ticket.code,/^\d{6}$/);
  const ticketState=await ticketStored(),ticketCode=ticketState.guests[456].ticket;
  assert.equal(ticketState.guests[457].ticket,undefined);assert.equal(ticketState.guests[457].ticketCode,undefined,'Opening one ticket must tolerate and preserve unopened legacy bookings.');
  assert.match(ticketCode,/^[A-F0-9]{12}$/);assert.match(ticketState.guests[456].ticketCode.secret,/^[a-f0-9]{64}$/);
  assert.equal(ticketState.guests[456].ticketCode.ticket,ticketCode);
  const issuedAt=Date.parse(qrTicket.data.ticket.serverTime),expiresAt=Date.parse(qrTicket.data.ticket.codeExpiresAt);
  assert.equal(expiresAt,(Math.floor(issuedAt/60000)+1)*60000);assert.equal(ticketState.guests[456].ticketCode.issuedMinute,Math.floor(issuedAt/60000));
  assert.equal((await api(`events/${ticketId}/ticket-check`,{code:qrTicket.data.ticket.code},456)).status,400);
  assert.equal((await ticketStored()).ticketCheckAttempts,undefined,'Guests cannot mutate organiser rate limits.');
  const otpValidated=await api(`events/${ticketId}/ticket-check`,{code:qrTicket.data.ticket.code});
  assert.equal(otpValidated.status,200);assert.equal(otpValidated.data.ticket.valid,true);assert.equal(otpValidated.data.ticket.code,ticketCode);
  const guestTicketProjection=(await api(`events/${ticketId}`,null,456)).data.event;
  assert.equal(guestTicketProjection.ticket.code,undefined);assert.equal(guestTicketProjection.ticketCode,undefined);
  const managerTicketProjection=(await api(`events/${ticketId}`)).data.event;
  const ticketSeed=ticketState.guests[456].ticketCode.secret;
  for(const projection of [guestTicketProjection,managerTicketProjection,(await api('bootstrap',null,456)).data,(await api('admin/overview',null,999001)).data]){
    const projected=JSON.stringify(projection);assert.ok(!projected.includes(ticketSeed));assert.ok(!projected.includes('"ticketCode":'));assert.ok(!projected.includes('"code":"'+qrTicket.data.ticket.code+'"'));
  }
  assert.deepEqual((await ticketStored()).guests[456].ticketCode,ticketState.guests[456].ticketCode,'Reading app pages must not rotate or issue a code.');
  const expiredTicketState=await ticketStored();expiredTicketState.guests[456].ticketCode.issuedMinute--;
  await db.prepare("UPDATE records SET data=? WHERE kind='events' AND id=?").bind(JSON.stringify(expiredTicketState),ticketId).run();
  assert.equal((await api(`events/${ticketId}/ticket-check`,{code:qrTicket.data.ticket.code})).data.ticket.valid,false,'Only codes requested in the current minute may validate.');
  const refreshedTicket=await currentTicket();assert.match(refreshedTicket.data.ticket.code,/^\d{6}$/);
  assert.equal((await ticketStored()).guests[456].ticket,ticketCode,'Refreshing a short code preserves legacy QR and check-in identity.');
  const checkinMessages=()=>telegramCalls.filter(c=>c.method==='sendMessage' && c.params.chat_id===456 && c.params.text?.startsWith('✅ Checked in\n'+ticketInput.title));
  const validated=await api(`events/${ticketId}/ticket-check`,{code:`XE1:${ticketId}:${ticketCode}`});assert.equal(validated.data.ticket.valid,true);assert.equal(validated.data.ticket.checkedInAt,null);
  assert.equal(checkinMessages().length,0);
  const admitted=await api(`events/${ticketId}/ticket-check`,{code:refreshedTicket.data.ticket.code,checkIn:true});assert.equal(admitted.data.ticket.valid,true);assert.equal(admitted.data.ticket.alreadyCheckedIn,false);assert.equal(admitted.data.ticket.code,ticketCode);
  // The notification commits with attendance; background delivery may still be draining older messages.
  const queuedCheckins=async()=> (await db.prepare("SELECT params FROM outbox WHERE method='sendMessage' AND json_extract(params,'$.chat_id')=456 AND json_extract(params,'$.text')=?").bind('✅ Checked in\n'+ticketInput.title+'\n1 person').all()).results;
  const queued=await queuedCheckins();assert.ok(checkinMessages().length===1 || queued.length===1);
  assert.match((checkinMessages()[0]?.params || JSON.parse(queued[0].params)).text,/1 person$/);
  const repeated=await api(`events/${ticketId}/ticket-check`,{code:ticketCode,checkIn:true});assert.equal(repeated.data.ticket.alreadyCheckedIn,true);assert.equal(repeated.data.ticket.checkedInAt,admitted.data.ticket.checkedInAt);
  const stillQueued=await queuedCheckins();assert.ok(stillQueued.length<=1);assert.ok(checkinMessages().length<=1);
  assert.ok(checkinMessages().length===1 || stillQueued.length===1);
  const checkedEvent=JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='events' AND id=?").bind(ticketId).first()).data);assert.equal(checkedEvent.checkIns[ticketCode].userId,456);
  const rateTicket=await currentTicket(),rateState=await ticketStored();
  rateState.ticketCheckAttempts={123:{minute:Math.floor(Date.parse(rateTicket.data.ticket.serverTime)/60000),failed:9}};
  await db.prepare("UPDATE records SET data=? WHERE kind='events' AND id=?").bind(JSON.stringify(rateState),ticketId).run();
  const wrongCode=rateTicket.data.ticket.code==='000000'?'999999':'000000';
  assert.equal((await api(`events/${ticketId}/ticket-check`,{code:wrongCode})).data.ticket.valid,false);
  assert.equal((await ticketStored()).ticketCheckAttempts[123].failed,10,'Failed short-code attempts must persist in D1.');
  const throttledTicket=await api(`events/${ticketId}/ticket-check`,{code:rateTicket.data.ticket.code});
  assert.equal(throttledTicket.data.ticket.valid,false);assert.match(throttledTicket.data.ticket.reason,/Too many incorrect codes/);
  assert.equal((await api(`events/${ticketId}/ticket-check`,{code:ticketCode})).data.ticket.valid,true,'Rate limiting must leave legacy QR/manual recovery usable.');
  assert.deepEqual((await ticketStored()).checkIns,checkedEvent.checkIns,'Expired and throttled OTP attempts cannot change attendance.');
  await api(`events/${ticketId}/cancel`,{confirm:true});assert.equal((await api(`events/${ticketId}/ticket-check`,{code:ticketCode})).data.ticket.valid,false);
  const namedInput={...ticketInput,title:'Named workflow',invitationMode:'named',askParticipantCount:true,inviteMessage:'Join our club celebration!',guestNames:'Alex Smith = 3\nSam Jones',requestId:'77777777-7777-7777-7777-777777777777'};
  const namedEvent=await api('events',namedInput);assert.equal(namedEvent.status,200);assert.equal(namedEvent.data.event.invitees.length,2);assert.equal(namedEvent.data.event.oneTimeInvite,true);assert.equal(namedEvent.data.event.requireApproval,false);assert.equal(namedEvent.data.event.askParticipantCount,false);
  const namedId=namedEvent.data.event.id,personalUrl=namedEvent.data.event.invitees[0].url;
  await message(5010,'/start '+new URL(personalUrl).searchParams.get('start'),456);
  await message(5011,'/start '+new URL(personalUrl).searchParams.get('start'),789);
  assert.equal((await api(`events/${namedId}`,null,789)).status,200);
  const personalView=(await api(`events/${namedId}`,null,456)).data.event;assert.equal(personalView.guestName,'Alex Smith');assert.equal(personalView.invitees,undefined);
  await callback(5012,`r:${namedId}:yes`,456);
  assert.equal(JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='sessions' AND id='456'").first()).data).step,'phone');
  await message(5013,'/skip',456);await message(5014,'/skip',456);
  const acceptedNamed=(await api(`events/${namedId}`,null,456)).data.event;assert.equal(acceptedNamed.participants,3);assert.equal(acceptedNamed.approval,'approved');
  assert.equal((await api(`events/${namedId}`,null,789)).status,403);
  const editedNamed=await api(`events/${namedId}/schedule`,{...namedInput,title:'Edited title',location:'Edited address',description:'Edited description',inviteMessage:'Updated welcome message',guestNames:'Alex Smith = 3\nSam Jones\nTaylor'});
  assert.equal(editedNamed.status,200);assert.equal(editedNamed.data.event.invitees[0].url,personalUrl);
  const freshNamed=(await api(`events/${namedId}`)).data.event;
  assert.equal(freshNamed.title,'Edited title');assert.equal(freshNamed.location,'Edited address');assert.equal(freshNamed.inviteMessage,'Updated welcome message');assert.equal(freshNamed.questions,undefined);assert.equal(freshNamed.invitees[0].participants,3);
  assert.equal((await api(`events/${namedId}/schedule`,{...namedInput,guestNames:'Alex Smith = 4\nSam Jones'})).status,400);
  assert.equal((await api(`events/${namedId}/schedule`,{...namedInput,qrEnabled:'no'})).status,400);
  assert.equal((await api(`events/${namedId}/schedule`,{...namedInput,inviteMessage:'X'.repeat(1001)})).status,400);
  assert.equal((await api(`events/${namedId}/schedule`,{...namedInput,invitationMode:'tickets'})).status,400);
  assert.equal((await api(`events/${namedId}/schedule`,{...namedInput,guestNames:'Sam Jones'})).status,400);
  // A named invitation can suggest, confirm or explicitly ask for group size.
  const countInput={...ticketInput,title:'Named attendee choices',invitationMode:'named',qrEnabled:false,askParticipantCount:false,askPhone:false,askComments:false,guestNames:'Default Guest = 3\nConfirm Guest = 4!\nChoose Guest = ?\nChange Guest = 2!',requestId:'88888888-8888-8888-8888-888888888888'};
  const countCreated=await api('events',countInput);assert.equal(countCreated.status,200);
  const countId=countCreated.data.event.id;
  const countRecord=async()=>JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='events' AND id=?").bind(countId).first()).data);
  const countSession=async uid=>{const row=await db.prepare("SELECT data FROM records WHERE kind='sessions' AND id=?").bind(String(uid)).first();return row ? JSON.parse(row.data):null;};
  let countUpdate=7000;
  const openCountInvite=async (guestName,uid)=>{const link=countCreated.data.event.invitees.find(g=>g.name===guestName).url;await message(countUpdate++,'/start '+new URL(link).searchParams.get('start'),uid);};
  await openCountInvite('Default Guest',801);
  await callback(countUpdate++,`group:${countId}:edit:0`,801);
  let countState=await countSession(801);assert.equal(countState.step,'participants');
  await callback(countUpdate++,`size:${countId}:2:${countState.countToken}`,801);
  let countGuest=(await countRecord()).guests[801];assert.equal(countGuest.status,'later');assert.equal(countGuest.participants,2);
  await openCountInvite('Default Guest',801);
  assert.equal((await countRecord()).guests[801].participants,2);
  await callback(countUpdate++,`r:${countId}:yes:${countGuest.responseVersion}`,801);
  countGuest=(await countRecord()).guests[801];assert.equal(countGuest.status,'yes');assert.equal(countGuest.participants,2);assert.equal(countGuest.approval,'approved');assert.equal(await countSession(801),null);
  const approvedCountGuest=(await countRecord()).guests[801],oldCountTicket=approvedCountGuest.ticket;
  assert.ok(oldCountTicket);assert.equal(approvedCountGuest.approval,'approved');
  await callback(countUpdate++,`group:${countId}:edit:${approvedCountGuest.responseVersion}`,801);
  countState=await countSession(801);
  await callback(countUpdate++,`size:${countId}:3:${countState.countToken}`,801);
  countGuest=(await countRecord()).guests[801];assert.equal(countGuest.participants,3);assert.equal(countGuest.approval,'approved');assert.ok(countGuest.ticket);assert.notEqual(countGuest.ticket,oldCountTicket);assert.ok(countGuest.responseVersion>approvedCountGuest.responseVersion);
  assert.equal((await api(`events/${countId}/ticket-check`,{code:oldCountTicket})).data.ticket.valid,false);
  await openCountInvite('Default Guest',801);assert.equal((await countRecord()).guests[801].participants,3);
  await openCountInvite('Confirm Guest',802);
  await callback(countUpdate++,`r:${countId}:yes:0`,802);
  countState=await countSession(802);assert.equal(countState.step,'participantConfirm');assert.equal((await countRecord()).guests[802].status,'later');
  await callback(countUpdate++,`count-confirm:${countId}:yes:${countState.countToken}`,802);
  countGuest=(await countRecord()).guests[802];assert.equal(countGuest.status,'yes');assert.equal(countGuest.participants,4);assert.equal(countGuest.approval,'approved');assert.equal(await countSession(802),null);
  await openCountInvite('Change Guest',804);
  await callback(countUpdate++,`r:${countId}:yes:0`,804);
  countState=await countSession(804);assert.equal(countState.step,'participantConfirm');
  await callback(countUpdate++,`count-confirm:${countId}:change:${countState.countToken}`,804);
  countState=await countSession(804);assert.equal(countState.step,'participants');
  await callback(countUpdate++,`size:${countId}:5:${countState.countToken}`,804);
  assert.equal((await countRecord()).guests[804].participants,5);assert.equal(await countSession(804),null);
  await openCountInvite('Choose Guest',803);
  await callback(countUpdate++,`r:${countId}:yes:0`,803);
  countState=await countSession(803);assert.equal(countState.step,'participants');
  await callback(countUpdate++,`size:${countId}:10:${countState.countToken}`,803);
  countGuest=(await countRecord()).guests[803];assert.equal(countGuest.status,'yes');assert.equal(countGuest.participants,10);assert.equal(await countSession(803),null);
  assert.equal((await api(`events/${countId}`)).data.event.counts.pendingParticipants,0);assert.equal((await api(`events/${countId}`)).data.event.counts.participants,22);
  // One-time personal links lock only after the first final RSVP, including Reject and Maybe.
  const oneTimeInput={...ticketInput,title:'One-time personal invitations',invitationMode:'named',askPhone:false,askComments:false,askParticipantCount:true,requireApproval:true,guestNames:'Accept Guest\nReject Guest\nMaybe Guest\nRace Guest\nDelayed Guest = ?',requestId:'dededede-dede-dede-dede-dededededede'};
  const oneTimeCreated=await api('events',oneTimeInput);assert.equal(oneTimeCreated.status,200);
  const oneTimeId=oneTimeCreated.data.event.id;
  assert.equal(oneTimeCreated.data.event.oneTimeInvite,true);assert.equal(oneTimeCreated.data.event.requireApproval,false);assert.equal(oneTimeCreated.data.event.askParticipantCount,false);
  const inviteRecord=async id=>JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='events' AND id=?").bind(id).first()).data);
  let inviteUpdate=10000;
  const inviteToken=guestName=>new URL(oneTimeCreated.data.event.invitees.find(guest=>guest.name===guestName).url).searchParams.get('start');
  const openOneTime=async(guestName,uid)=>message(inviteUpdate++,'/start '+inviteToken(guestName),uid);
  const respondOneTime=async(uid,status)=>{const guest=(await inviteRecord(oneTimeId)).guests[uid];await callback(inviteUpdate++,`r:${oneTimeId}:${status}:${guest?.responseVersion || 0}`,uid);};
  await Promise.all([openOneTime('Accept Guest',1101),openOneTime('Accept Guest',1102)]);
  assert.equal((await api(`events/${oneTimeId}`,null,1101)).status,200);assert.equal((await api(`events/${oneTimeId}`,null,1102)).status,200);
  await respondOneTime(1101,'later');
  let oneTimeStored=await inviteRecord(oneTimeId),acceptToken=inviteToken('Accept Guest').split('_').at(-1);
  assert.ok(!oneTimeStored.invitees[acceptToken].claimedBy);assert.ok(!oneTimeStored.invitees[acceptToken].respondedBy);
  await respondOneTime(1102,'yes');
  oneTimeStored=await inviteRecord(oneTimeId);
  assert.equal(oneTimeStored.invitees[acceptToken].claimedBy,1102);assert.equal(oneTimeStored.invitees[acceptToken].respondedBy,1102);
  assert.equal(oneTimeStored.guests[1102].status,'yes');assert.equal(oneTimeStored.guests[1102].approval,'approved');assert.equal(oneTimeStored.guests[1101],undefined);
  assert.equal((await api(`events/${oneTimeId}`,null,1101)).status,403);
  await respondOneTime(1101,'yes');assert.equal((await inviteRecord(oneTimeId)).guests[1101],undefined);
  await openOneTime('Accept Guest',1101);assert.equal((await api(`events/${oneTimeId}`,null,1101)).status,403);
  // Older stored invitations had claimedBy only; revising a final RSVP to Later must preserve that lock.
  const olderBinding=await inviteRecord(oneTimeId);delete olderBinding.invitees[acceptToken].respondedBy;
  await db.prepare("UPDATE records SET data=? WHERE kind='events' AND id=?").bind(JSON.stringify(olderBinding),oneTimeId).run();
  await respondOneTime(1102,'later');assert.equal((await inviteRecord(oneTimeId)).invitees[acceptToken].respondedBy,1102);
  await openOneTime('Accept Guest',1101);assert.equal((await api(`events/${oneTimeId}`,null,1101)).status,403);
  // The holder can revise their RSVP; choosing Later afterwards never releases a consumed link.
  await openOneTime('Accept Guest',1102);await respondOneTime(1102,'maybe');await respondOneTime(1102,'later');
  assert.equal((await inviteRecord(oneTimeId)).invitees[acceptToken].respondedBy,1102);
  await openOneTime('Accept Guest',1101);assert.equal((await api(`events/${oneTimeId}`,null,1101)).status,403);
  await respondOneTime(1102,'no');assert.equal((await inviteRecord(oneTimeId)).guests[1102].status,'no');
  for(const [guestName,status,holder,forwarded] of [['Reject Guest','no',1111,1112],['Maybe Guest','maybe',1121,1122]]){
    await openOneTime(guestName,holder);await respondOneTime(holder,status);await openOneTime(guestName,forwarded);
    const stored=await inviteRecord(oneTimeId),token=inviteToken(guestName).split('_').at(-1);
    assert.equal(stored.invitees[token].respondedBy,holder);assert.equal(stored.guests[holder].status,status);assert.equal(stored.guests[forwarded],undefined);
    assert.equal((await api(`events/${oneTimeId}`,null,forwarded)).status,403);
  }
  // Two already-opened copies racing to accept can produce only one final response.
  await Promise.all([openOneTime('Race Guest',1131),openOneTime('Race Guest',1132)]);
  await Promise.all([respondOneTime(1131,'yes'),respondOneTime(1132,'yes')]);
  oneTimeStored=await inviteRecord(oneTimeId);
  const raceToken=inviteToken('Race Guest').split('_').at(-1),raceHolder=oneTimeStored.invitees[raceToken].respondedBy;
  assert.ok([1131,1132].includes(raceHolder));assert.equal(oneTimeStored.guests[raceHolder].status,'yes');assert.equal(oneTimeStored.guests[raceHolder===1131?1132:1131],undefined);
  assert.equal(Object.values(oneTimeStored.guests).filter(guest=>guest.invitationToken===raceToken && ['yes','no','maybe'].includes(guest.status)).length,1);
  // A final response from another account invalidates a count picker that was already open.
  await openOneTime('Delayed Guest',1141);await openOneTime('Delayed Guest',1142);await respondOneTime(1141,'yes');
  const delayedSession=await countSession(1141);assert.equal(delayedSession.step,'participants');
  await respondOneTime(1142,'no');await callback(inviteUpdate++,`size:${oneTimeId}:4:${delayedSession.countToken}`,1141);
  oneTimeStored=await inviteRecord(oneTimeId);assert.equal(oneTimeStored.guests[1141],undefined);assert.equal(oneTimeStored.guests[1142].status,'no');assert.equal(await countSession(1141),null);
  // The setting is editable before responses; disabling it allows multiple accounts to reuse a link.
  const reusableInput={...oneTimeInput,title:'Reusable personal link',guestNames:'Reusable Guest',oneTimeInvite:false,requestId:'acacacac-acac-acac-acac-acacacacacac'};
  const reusableCreated=await api('events',reusableInput);assert.equal(reusableCreated.status,200);assert.equal(reusableCreated.data.event.oneTimeInvite,false);
  const reusableId=reusableCreated.data.event.id;
  assert.equal((await api(`events/${reusableId}/schedule`,{...reusableInput,oneTimeInvite:true})).data.event.oneTimeInvite,true);
  assert.equal((await api(`events/${reusableId}/schedule`,{...reusableInput,oneTimeInvite:false})).data.event.oneTimeInvite,false);
  const reusableStart=new URL(reusableCreated.data.event.invitees[0].url).searchParams.get('start');
  for(const uid of [1151,1152]){await message(inviteUpdate++,'/start '+reusableStart,uid);await callback(inviteUpdate++,`r:${reusableId}:yes:0`,uid);assert.equal((await api(`events/${reusableId}`,null,uid)).status,200);}
  assert.equal((await api(`events/${reusableId}`)).data.event.counts.yes,2);
  assert.equal((await api(`events/${reusableId}/schedule`,{...reusableInput,oneTimeInvite:true})).status,400);
  assert.equal((await api(`events/${reusableId}`)).data.event.oneTimeInvite,false);
  assert.equal((await api(`events/${reusableId}/schedule`,{...reusableInput,oneTimeInvite:'yes'})).status,400);
  assert.equal((await api('events',{...reusableInput,oneTimeInvite:'yes',requestId:'bcbcbcbc-bcbc-bcbc-bcbc-bcbcbcbcbcbc'})).status,400);
  // A one-time general ticket link also stays open through name entry and closes on final booking.
  const singleTicketInput={...ticketInput,title:'One-time ticket link',oneTimeInvite:true,requireApproval:false,askPhone:false,askComments:false,requestId:'cdcdcdcd-cdcd-cdcd-cdcd-cdcdcdcdcdcd'};
  const singleTicketCreated=await api('events',singleTicketInput);assert.equal(singleTicketCreated.status,200);assert.equal(singleTicketCreated.data.event.oneTimeInvite,true);
  const singleTicketId=singleTicketCreated.data.event.id;
  for(const uid of [1161,1162]){await message(inviteUpdate++,`/start e_${singleTicketId}`,uid);await callback(inviteUpdate++,`book:${singleTicketId}`,uid);assert.equal((await countSession(uid)).step,'name');}
  assert.ok(!(await inviteRecord(singleTicketId)).inviteClaimedBy);
  await message(inviteUpdate++,'First ticket holder',1161);await message(inviteUpdate++,'Stale ticket holder',1162);
  const singleTicketStored=await inviteRecord(singleTicketId);assert.equal(singleTicketStored.inviteClaimedBy,1161);assert.equal(singleTicketStored.guests[1161].status,'yes');assert.equal(singleTicketStored.guests[1162],undefined);assert.equal(await countSession(1162),null);
  await message(inviteUpdate++,`/start e_${singleTicketId}`,1162);assert.equal((await api(`events/${singleTicketId}`,null,1162)).status,403);
  const profileSaved=await api('preferences',{timezone:'Australia/Sydney',profileName:'Profile name',profilePhone:'+61 400 123 456'});assert.equal(profileSaved.status,200);
  assert.equal((await api('bootstrap')).data.preference.profileName,'Profile name');assert.equal((await api('bootstrap',null,789)).data.preference.profilePhone,'');
  assert.equal((await api('preferences',{timezone:'UTC',profilePhone:'invalid'})).status,400);
  assert.equal((await api('bootstrap')).data.preference.timezone,'Australia/Sydney');
  const photoForm=new FormData();photoForm.set('photo',new File([new Uint8Array([255,216,255])],'profile.jpg',{type:'image/jpeg'}));
  const photoRequest=new Request('https://test/upload',{method:'POST',body:photoForm}),photoBytes=await photoRequest.arrayBuffer();
  assert.equal((await mf.dispatchFetch('https://test/api/profile/photo',{method:'POST',headers:{Authorization:'tma '+initData(123),'Content-Type':photoRequest.headers.get('Content-Type')},body:photoBytes})).status,200);
  assert.equal((await api('bootstrap')).data.preference.hasPhoto,true);assert.equal((await api('bootstrap')).data.preference.profilePhoto,undefined);
  assert.equal((await mf.dispatchFetch('https://test/api/profile/photo',{headers:{Authorization:'tma '+initData(123)}})).status,200);
  assert.equal((await mf.dispatchFetch('https://test/api/profile/photo',{headers:{Authorization:'tma '+initData(789)}})).status,404);
  assert.equal((await mf.dispatchFetch('https://test/api/profile/photo',{method:'DELETE',headers:{Authorization:'tma '+initData(123)}})).status,200);
  const iconUpload=uid=>mf.dispatchFetch('https://test/api/branding/icon',{method:'POST',headers:{Authorization:'tma '+initData(uid),'Content-Type':photoRequest.headers.get('Content-Type')},body:photoBytes});
  assert.equal((await iconUpload(123)).status,403);
  assert.equal((await iconUpload(999001)).status,200);
  assert.equal((await api('bootstrap')).data.branding.hasIcon,true);
  assert.equal((await mf.dispatchFetch('https://test/api/branding/icon',{headers:{Authorization:'tma '+initData(789)}})).status,200);
  assert.equal((await mf.dispatchFetch('https://test/api/branding/icon',{method:'DELETE',headers:{Authorization:'tma '+initData(123)}})).status,403);
  assert.equal((await mf.dispatchFetch('https://test/api/branding/icon',{method:'DELETE',headers:{Authorization:'tma '+initData(999001)}})).status,200);
  assert.equal((await api('bootstrap')).data.branding.hasIcon,false);
  assert.equal((await api('bootstrap')).data.preference.hasPhoto,false);
  await callback(6000,`u:${galleryId}`);
  await message(6001,undefined,123,{document:{file_id:'image-document',file_name:'photo.png',mime_type:'image/png',file_size:4,thumbnail:{file_id:'image-thumb'}}});
  await message(6002,undefined,123,{video:{file_id:'video-file',file_size:30000000,thumbnail:{file_id:'video-thumb'}}});
  const previewGallery=(await api(`events/${galleryId}/gallery`)).data.media;
  const documentPreview=previewGallery.find(f=>f.filename==='photo.png'),videoPreview=previewGallery.find(f=>f.type==='video');
  assert.equal(documentPreview.previewKind,'photo');assert.equal(videoPreview.previewKind,'video');assert.equal(videoPreview.hasThumbnail,true);
  assert.doesNotMatch(JSON.stringify(previewGallery),/image-thumb|video-thumb|image-document/);
  assert.equal((await mf.dispatchFetch(`https://test/api/events/${galleryId}/media/${documentPreview.id}`,{headers:{Authorization:'tma '+initData(123)}})).headers.get('Content-Type'),'image/png');
  assert.equal((await mf.dispatchFetch(`https://test/api/events/${galleryId}/media/${videoPreview.id}/thumbnail`,{headers:{Authorization:'tma '+initData(123)}})).status,200);
  assert.equal((await mf.dispatchFetch(`https://test/api/events/${galleryId}/media/${videoPreview.id}`,{headers:{Authorization:'tma '+initData(123)}})).status,413);
  // A one-use co-host link grants event management, but never ownership or payment control.
  const cohostInput={...input,date:'2099-10-24',title:'Co-host workflow',invitationMode:'named',guestNames:'Event guest = 2',askPhone:false,askComments:false,qrEnabled:true,requireApproval:true,hideLocation:true,ticketInfo:'PRIVATE CO-HOST TICKET',permissions:{guestList:false,uploadMedia:false,viewMedia:false},requestId:'99999999-9999-9999-9999-999999999999'};
  const cohostCreated=await api('events',cohostInput);assert.equal(cohostCreated.status,200);
  const cohostId=cohostCreated.data.event.id;
  assert.equal(cohostCreated.data.event.isOwner,true);assert.equal(cohostCreated.data.event.isManager,true);assert.equal(cohostCreated.data.event.isCoHost,false);assert.match(cohostCreated.data.event.cohostVersion,/^[a-f0-9]{16}$/);assert.deepEqual(cohostCreated.data.event.cohostLinks,[]);
  assert.equal((await api(`events/${cohostId}`,null,901)).status,403);
  const cohostInvited=await api(`events/${cohostId}/cohost/invite`,{version:cohostCreated.data.event.cohostVersion,label:'Door team'});assert.equal(cohostInvited.status,200);
  const cohostUrl=cohostInvited.data.event.cohostInviteUrl,pendingCohostVersion=cohostInvited.data.event.cohostVersion;
  const firstCohostLinkId=cohostInvited.data.event.cohostLinks[0].id;
  assert.equal(cohostInvited.data.event.cohostLinks[0].label,'Door team');assert.equal(cohostInvited.data.event.cohostLinks[0].status,'pending');assert.equal(cohostInvited.data.event.cohostLinks[0].token,undefined);
  assert.match(cohostUrl,/\?start=c_[a-f0-9]{16}_[a-f0-9]{32}$/);
  assert.equal((await api(`events/${cohostId}/cohost/invite`,{version:cohostCreated.data.event.cohostVersion,label:'Stale request'})).status,400);
  assert.equal((await api(`events/${cohostId}/cohost/invite`,{version:pendingCohostVersion,label:'x'.repeat(81)})).status,400);
  const secondCohostInvite=await api(`events/${cohostId}/cohost/invite`,{version:pendingCohostVersion,label:'Media team'});assert.equal(secondCohostInvite.status,200);
  const secondCohostEntry=secondCohostInvite.data.event.cohostLinks[1];assert.equal(secondCohostEntry.label,'Media team');assert.equal(secondCohostInvite.data.event.cohostLinks[0].url,cohostUrl);
  await message(8000,'/start '+new URL(cohostUrl).searchParams.get('start'),901);
  const cohostView=(await api(`events/${cohostId}`,null,901)).data.event;
  assert.equal(cohostView.isOwner,false);assert.equal(cohostView.isManager,true);assert.equal(cohostView.isCoHost,true);assert.equal(cohostView.cohost.id,901);
  assert.equal(cohostView.location,cohostInput.location);assert.equal(cohostView.ticketInfo,cohostInput.ticketInfo);assert.equal(cohostView.invitees.length,1);assert.ok(cohostView.guestRoster);
  assert.equal(cohostView.cohostInviteUrl,undefined);assert.equal(cohostView.cohostVersion,undefined);assert.equal(cohostView.cohostLinks,undefined);
  for(const link of [cohostUrl,secondCohostEntry.url])assert.equal(JSON.stringify(cohostView).includes(new URL(link).searchParams.get('start').split('_').at(-1)),false);
  assert.deepEqual(cohostView.cohosts.map(host=>host.id),[901]);
  assert.ok((await api('bootstrap',null,901)).data.events.some(e=>e.id===cohostId && e.isManager && !e.isOwner));
  await message(8001,'/start '+new URL(cohostUrl).searchParams.get('start'),904);
  assert.equal((await api(`events/${cohostId}`,null,904)).status,403);
  assert.equal((await api(`events/${cohostId}/cohost/revoke`,{version:pendingCohostVersion,linkId:firstCohostLinkId})).status,400);
  // An existing co-host cannot consume another person's invitation.
  await message(8020,'/start '+new URL(secondCohostEntry.url).searchParams.get('start'),901);
  assert.equal((await api(`events/${cohostId}`)).data.event.cohostLinks[1].status,'pending');
  await message(8021,'/start '+new URL(secondCohostEntry.url).searchParams.get('start'),903);
  const secondCohostView=(await api(`events/${cohostId}`,null,903)).data.event;assert.equal(secondCohostView.isManager,true);assert.deepEqual(secondCohostView.cohosts.map(host=>host.id),[901,903]);
  assert.ok((await api('bootstrap',null,903)).data.events.some(e=>e.id===cohostId && e.isCoHost));assert.equal(secondCohostView.location,cohostInput.location);
  // Cancelling one pending link preserves both claimed roles and the link history.
  const beforeThird=(await api(`events/${cohostId}`)).data.event;
  const thirdCohostInvite=await api(`events/${cohostId}/cohost/invite`,{version:beforeThird.cohostVersion,label:'Spare helper'});assert.equal(thirdCohostInvite.status,200);
  const thirdCohostEntry=thirdCohostInvite.data.event.cohostLinks[2];
  assert.equal((await api(`events/${cohostId}/cohost/revoke`,{version:thirdCohostInvite.data.event.cohostVersion})).status,400);
  const cancelledCohostLink=await api(`events/${cohostId}/cohost/revoke`,{version:thirdCohostInvite.data.event.cohostVersion,linkId:thirdCohostEntry.id});assert.equal(cancelledCohostLink.status,200);
  assert.deepEqual(cancelledCohostLink.data.event.cohosts.map(host=>host.id),[901,903]);assert.equal(cancelledCohostLink.data.event.cohostLinks[2].status,'revoked');assert.equal(cancelledCohostLink.data.event.cohostLinks[2].url,null);
  await message(8022,'/start '+new URL(thirdCohostEntry.url).searchParams.get('start'),904);assert.equal((await api(`events/${cohostId}`,null,904)).status,403);
  const cohostOwnerView=(await api(`events/${cohostId}`)).data.event;
  assert.equal(cohostOwnerView.cohost.id,901);assert.equal(cohostOwnerView.cohostInviteUrl,null);
  assert.equal((await api(`events/${cohostId}/cohost/invite`,{version:cohostOwnerView.cohostVersion},901)).status,400);
  assert.equal((await api(`events/${cohostId}/cohost/revoke`,{version:cohostOwnerView.cohostVersion,linkId:secondCohostEntry.id},901)).status,400);
  assert.equal(cohostOwnerView.cohostLinks[0].cohost.id,901);assert.equal(cohostOwnerView.cohostLinks[0].cohost.name,'Tester');assert.equal(cohostOwnerView.cohostLinks[0].cohost.username,'');
  assert.equal((await api(`events/${cohostId}/cancel`,{confirm:true},901)).status,400);
  assert.equal((await api(`events/${cohostId}/delete`,{confirm:true},901)).status,400);
  assert.equal((await api(`events/${cohostId}/schedule`,{...cohostInput,paymentMethod:'bank',displayPrice:'$20',paymentInstructions:'Transfer',paymentTerms:'No refunds'},901)).status,400);
  assert.equal((await api(`events/${cohostId}/schedule`,{...cohostInput,paymentTerms:'Changed terms'},901)).status,400);
  assert.equal((await api(`events/${cohostId}/schedule`,{...cohostInput,invitationMode:'tickets'},901)).status,400);
  const cohostEdited=await api(`events/${cohostId}/schedule`,{...cohostInput,title:'Updated by co-host',location:'Updated private venue',guestNames:'Event guest = 2\nAnother guest',permissions:{guestList:false,uploadMedia:true,viewMedia:false},paymentMethod:'free',starPrice:0,starPricing:'group',displayPrice:'',paymentInstructions:'',paymentUrl:'',paymentTerms:''},901);
  assert.equal(cohostEdited.status,200);assert.equal(cohostEdited.data.event.title,'Updated by co-host');assert.equal(cohostEdited.data.event.invitees.length,2);
  assert.equal((await api(`events/${cohostId}/schedule`,{...cohostInput,title:'Updated by second co-host',location:'Updated private venue',guestNames:'Event guest = 2\nAnother guest',permissions:{guestList:false,uploadMedia:true,viewMedia:false}},903)).status,200);
  const cohostStored=()=>db.prepare("SELECT data FROM records WHERE kind='events' AND id=?").bind(cohostId).first().then(row=>JSON.parse(row.data));
  assert.equal((await cohostStored()).owner,123);assert.equal((await cohostStored()).guests[901],undefined);
  const cohostBanner=await mf.dispatchFetch(`https://test/api/events/${cohostId}/banner`,{method:'POST',headers:{Authorization:'tma '+initData(901),'Content-Type':photoRequest.headers.get('Content-Type')},body:photoBytes});assert.equal(cohostBanner.status,200);
  assert.equal((await mf.dispatchFetch(`https://test/api/events/${cohostId}/banner`,{headers:{Authorization:'tma '+initData(901)}})).status,200);
  await callback(8002,`u:${cohostId}`,901);await message(8003,undefined,901,{photo:[{file_id:'cohost-photo',file_size:3}]});
  const cohostGallery=await api(`events/${cohostId}/gallery`,null,901);assert.equal(cohostGallery.status,200);assert.equal(cohostGallery.data.canUpload,true);assert.equal(cohostGallery.data.media.length,1);
  assert.equal((await api(`events/${cohostId}/upload-qr`,null,901)).status,200);
  const cohostMediaId=cohostGallery.data.media[0].id;
  assert.equal((await api(`events/${cohostId}/media/${cohostMediaId}/send`,{},901)).status,200);
  const eventGuestUrl=cohostCreated.data.event.invitees[0].url;
  await message(8004,'/start '+new URL(eventGuestUrl).searchParams.get('start'),902);await callback(8005,`r:${cohostId}:yes:0`,902);
  const cohostGuestView=(await api(`events/${cohostId}`,null,902)).data.event;
  assert.equal(cohostGuestView.location,'Updated private venue');assert.equal(cohostGuestView.cohost,undefined);assert.equal(cohostGuestView.guestRoster,undefined);assert.equal(cohostGuestView.cohostInviteUrl,undefined);assert.equal(cohostGuestView.cohostVersion,undefined);
  const cohostGuest=(await cohostStored()).guests[902];assert.equal(cohostGuest.approval,'approved');assert.ok(cohostGuest.ticket);
  const cohostCheckin=await api(`events/${cohostId}/ticket-check`,{code:cohostGuest.ticket,checkIn:true},901);assert.equal(cohostCheckin.status,200);assert.equal(cohostCheckin.data.ticket.valid,true);assert.equal(cohostCheckin.data.ticket.participants,2);
  assert.equal((await api(`events/${cohostId}/ticket-check`,{code:cohostGuest.ticket},903)).data.ticket.valid,true);
  await callback(8023,`u:${cohostId}`,903);
  const secondSession=await db.prepare("SELECT data FROM records WHERE kind='sessions' AND id='903'").first();assert.ok(secondSession);
  const beforeRevocationMessages=telegramCalls.length;
  const cohostRevoked=await api(`events/${cohostId}/cohost/revoke`,{version:cohostOwnerView.cohostVersion,linkId:firstCohostLinkId});assert.equal(cohostRevoked.status,200);assert.equal(cohostRevoked.data.event.cohost.id,903);assert.deepEqual(cohostRevoked.data.event.cohosts.map(host=>host.id),[903]);assert.equal(cohostRevoked.data.event.cohostLinks[0].status,'revoked');assert.equal(cohostRevoked.data.event.cohostLinks[0].cohost.id,901);
  assert.equal((await api(`events/${cohostId}/cohost/revoke`,{version:cohostOwnerView.cohostVersion,linkId:secondCohostEntry.id})).status,400);
  assert.equal((await api(`events/${cohostId}/gallery`,null,903)).status,200);assert.equal((await db.prepare("SELECT data FROM records WHERE kind='sessions' AND id='903'").first()).data,secondSession.data);
  assert.equal((await api(`events/${cohostId}`,null,901)).status,403);assert.ok(!(await api('bootstrap',null,901)).data.events.some(e=>e.id===cohostId));
  assert.equal((await api(`events/${cohostId}/schedule`,cohostInput,901)).status,400);
  assert.equal(await db.prepare("SELECT data FROM records WHERE kind='sessions' AND id='901'").first(),null);
  assert.equal((await api(`events/${cohostId}/gallery`,null,901)).status,403);
  assert.equal((await api(`events/${cohostId}/ticket-check`,{code:cohostGuest.ticket},901)).status,400);
  assert.equal((await mf.dispatchFetch(`https://test/api/events/${cohostId}/banner`,{headers:{Authorization:'tma '+initData(901)}})).status,403);
  const pendingNotifications=(await db.prepare("SELECT method,params FROM outbox WHERE method='sendMessage'").all()).results.map(row=>({method:row.method,params:JSON.parse(row.params)}));
  const removalMessages=[...telegramCalls.slice(beforeRevocationMessages),...pendingNotifications].filter(call=>call.method==='sendMessage' && call.params.text?.includes('co-host access') && call.params.text.includes('removed'));
  assert.ok(removalMessages.some(call=>call.params.chat_id===901));assert.equal(removalMessages.some(call=>call.params.chat_id===903),false);
  // Revocation restores normal guest rights without changing an existing booking or ticket.
  const guestCohostInvite=await api(`events/${cohostId}/cohost/invite`,{version:cohostRevoked.data.event.cohostVersion,label:'Guest helper'});assert.equal(guestCohostInvite.status,200);
  await message(8007,'/start '+new URL(guestCohostInvite.data.event.cohostInviteUrl).searchParams.get('start'),902);
  const retainedGuest=(await cohostStored()).guests[902];assert.equal(retainedGuest.ticket,cohostGuest.ticket);assert.equal(retainedGuest.participants,2);assert.equal(retainedGuest.status,'yes');
  assert.match((await api(`events/${cohostId}/ticket`,{},902)).data.ticket.code,/^\d{6}$/);assert.equal((await cohostStored()).guests[902].ticket,cohostGuest.ticket);
  assert.equal((await api(`events/${cohostId}`)).data.event.counts.participants,2);
  const guestCohostOwner=(await api(`events/${cohostId}`)).data.event;
  const guestCohostLinkId=guestCohostOwner.cohostLinks.find(entry=>entry.status==='active' && entry.cohost.id===902).id;
  assert.equal((await api(`events/${cohostId}/cohost/revoke`,{version:guestCohostOwner.cohostVersion,linkId:guestCohostLinkId})).status,200);
  const restoredGuest=(await api(`events/${cohostId}`,null,902)).data.event;
  assert.equal(restoredGuest.isManager,false);assert.equal(restoredGuest.isOwner,false);assert.equal(restoredGuest.ticket.code,undefined);assert.equal((await cohostStored()).guests[902].ticket,cohostGuest.ticket);assert.equal(restoredGuest.participants,2);
  assert.equal((await api(`events/${cohostId}/gallery`,null,902)).status,403);
  const paidCohostInput={...cohostInput,title:'Paid co-host editing',invitationMode:'tickets',paymentMethod:'bank',displayPrice:'AUD $25',paymentInstructions:'Pay with your booking name as reference.',paymentTerms:'Contact the event owner about refunds.',requestId:'abababab-abab-abab-abab-abababababab'};
  const paidCohostCreated=await api('events',paidCohostInput);assert.equal(paidCohostCreated.status,200);
  const paidCohostId=paidCohostCreated.data.event.id;
  const paidCohostInvite=await api(`events/${paidCohostId}/cohost/invite`,{version:paidCohostCreated.data.event.cohostVersion,label:'Admissions'});
  await message(8008,'/start '+new URL(paidCohostInvite.data.event.cohostInviteUrl).searchParams.get('start'),905);
  const paidCohostView=(await api(`events/${paidCohostId}`,null,905)).data.event;
  assert.equal(paidCohostView.paymentInstructions,paidCohostInput.paymentInstructions);
  assert.equal((await api(`events/${paidCohostId}/schedule`,{...paidCohostInput,title:'Paid title updated by co-host'},905)).status,200);
  assert.equal((await api(`events/${paidCohostId}/schedule`,{...paidCohostInput,paymentInstructions:'A different bank account'},905)).status,400);
  assert.equal((await api(`events/${paidCohostId}/schedule`,{...paidCohostInput,displayPrice:'AUD $1'},905)).status,400);
  assert.equal(JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='events' AND id=?").bind(paidCohostId).first()).data).owner,123);
  // Approval belongs to ticket booking; a co-host can approve a request but cannot bypass payment.
  await message(8010,`/start e_${paidCohostId}`,907);await callback(8011,`book:${paidCohostId}`,907);await message(8012,'Ticket guest',907);
  const pendingCohostTicket=(await api(`events/${paidCohostId}`,null,907)).data.event;
  assert.equal(pendingCohostTicket.approval,'pending');assert.equal(pendingCohostTicket.location,null);
  const paidCohostStored=JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='events' AND id=?").bind(paidCohostId).first()).data);
  await callback(8013,`approve:${paidCohostId}:907:${paidCohostStored.guests[907].responseVersion}`,905);
  const approvedCohostTicket=(await api(`events/${paidCohostId}`,null,907)).data.event;
  assert.equal(approvedCohostTicket.approval,'approved');assert.equal(approvedCohostTicket.location,null);assert.equal(approvedCohostTicket.ticket,null);
  // Existing single-role JSON records remain readable and migrate only when changed.
  const legacyCohostCreated=await api('events',{...cohostInput,title:'Legacy co-host adapter',invitationMode:'tickets',requestId:'decafbad-1111-2222-3333-000000000001'});assert.equal(legacyCohostCreated.status,200);assert.equal(legacyCohostCreated.data.event.title,'Legacy co-host adapter');assert.equal(legacyCohostCreated.data.event.oneTimeInvite,false);
  const legacyCohostId=legacyCohostCreated.data.event.id;
  const legacyStored=JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='events' AND id=?").bind(legacyCohostId).first()).data);
  legacyStored.cohost={id:1001,name:'Legacy host',username:'legacy_host',joinedAt:'2026-10-01T00:00:00Z'};
  legacyStored.cohostInvite={token:'c'.repeat(32),createdAt:'2026-10-02T00:00:00Z'};
  legacyStored.guests[1001]={name:'Existing guest booking',status:'yes',approval:'approved',participants:2,payment:{status:'paid',amount:50},ticket:'ABCDEF987654'};
  delete legacyStored.cohostLinks;
  await db.prepare("UPDATE records SET data=? WHERE kind='events' AND id=?").bind(JSON.stringify(legacyStored),legacyCohostId).run();
  assert.ok((await api('bootstrap',null,1001)).data.events.some(e=>e.id===legacyCohostId && e.isManager));
  const legacyOwner=(await api(`events/${legacyCohostId}`)).data.event;
  assert.equal(legacyOwner.cohostLinks.length,2);assert.equal(legacyOwner.cohostLinks[0].cohost.username,'legacy_host');assert.equal(legacyOwner.cohostLinks[1].status,'pending');
  assert.deepEqual(JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='events' AND id=?").bind(legacyCohostId).first()).data),legacyStored);
  const legacyAdded=await api(`events/${legacyCohostId}/cohost/invite`,{version:legacyOwner.cohostVersion,label:'Additional helper'});assert.equal(legacyAdded.status,200);
  assert.equal(legacyAdded.data.event.cohostLinks[0].id,legacyOwner.cohostLinks[0].id);assert.equal(legacyAdded.data.event.cohostLinks[1].url,legacyOwner.cohostLinks[1].url);
  await message(8024,'/start '+new URL(legacyOwner.cohostLinks[1].url).searchParams.get('start'),1002);
  const legacyClaimed=(await api(`events/${legacyCohostId}`)).data.event;
  assert.equal(legacyClaimed.cohostLinks[1].id,legacyOwner.cohostLinks[1].id);assert.equal(legacyClaimed.cohostLinks[1].status,'active');assert.equal(legacyClaimed.cohostLinks[1].cohost.id,1002);
  assert.deepEqual(legacyClaimed.cohosts.map(host=>host.id),[1001,1002]);assert.ok((await api('bootstrap',null,1002)).data.events.some(e=>e.id===legacyCohostId && e.isManager));
  const legacyRevoked=await api(`events/${legacyCohostId}/cohost/revoke`,{version:legacyClaimed.cohostVersion,linkId:legacyOwner.cohostLinks[0].id});assert.equal(legacyRevoked.status,200);
  const legacyRestored=(await api(`events/${legacyCohostId}`,null,1001)).data.event;
  assert.equal(legacyRestored.isManager,false);assert.equal(legacyRestored.ticket.code,undefined);assert.equal((await api(`events/${legacyCohostId}`,null,1002)).data.event.isManager,true);
  const canonicalLegacy=JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='events' AND id=?").bind(legacyCohostId).first()).data);
  assert.deepEqual(canonicalLegacy.guests,legacyStored.guests);
  // A stale compatibility alias cannot resurrect access or leak a reusable event via bootstrap.
  canonicalLegacy.cohost={id:1003,name:'Stale alias',username:'stale_alias',joinedAt:'2026-10-01T00:00:00Z'};
  await db.prepare("UPDATE records SET data=? WHERE kind='events' AND id=?").bind(JSON.stringify(canonicalLegacy),legacyCohostId).run();
  assert.equal((await api(`events/${legacyCohostId}`,null,1003)).status,403);assert.ok(!(await api('bootstrap',null,1003)).data.events.some(e=>e.id===legacyCohostId));
  // Legacy malformed visibility cannot publish a personal-invitation event or its banner.
  const malformedNamed=await cohostStored();malformedNamed.isPublic=true;malformedNamed.banner='test-banner';
  await db.prepare("UPDATE records SET data=? WHERE kind='events' AND id=?").bind(JSON.stringify(malformedNamed),cohostId).run();
  assert.ok(!(await api('explore?timezone=Australia%2FSydney',null,906)).data.events.some(e=>e.id===cohostId));
  assert.equal((await api(`events/${cohostId}`,null,906)).status,403);
  assert.equal((await mf.dispatchFetch(`https://test/api/events/${cohostId}/banner`,{headers:{Authorization:'tma '+initData(906)}})).status,403);
  assert.equal((await mf.dispatchFetch(`https://test/api/events/${cohostId}/banner`)).status,401);
  assert.equal((await mf.dispatchFetch(`https://test/api/events/${cohostId}/banner`,{headers:{Authorization:'tma '+initData(902)}})).status,200);
  // Native Telegram creation persists each short step in D1 without opening App.
  const nativeCreator=777123,nativeOutsider=777124;
  const nativeSession=async()=>{
    const row=await db.prepare("SELECT data FROM records WHERE kind='sessions' AND id=?").bind(String(nativeCreator)).first();
    return row?JSON.parse(row.data):null;
  };
  await message(80000,'/start',nativeCreator);
  assert.equal((await api('preferences',{timezone:'Australia/Sydney'},nativeCreator)).status,200);
  await message(80001,'🎉 Create event',nativeCreator);
  assert.equal((await nativeSession()).flow,'chat-create');
  await message(80002,'Native button meetup',nativeCreator);
  const nativeDateSession=await nativeSession();
  assert.equal(nativeDateSession.step,'chat-date');
  const nativeDateCallback=`cc:${nativeDateSession.token}:date:2099-11-25`;
  await callback(80003,nativeDateCallback,nativeCreator);
  const nativeTimeSession=await nativeSession();
  assert.equal(nativeTimeSession.step,'chat-time');
  assert.notEqual(nativeTimeSession.token,nativeDateSession.token);
  await callback(80004,nativeDateCallback,nativeOutsider);
  assert.deepEqual(await nativeSession(),nativeTimeSession);
  await callback(80005,nativeDateCallback,nativeCreator);
  assert.deepEqual(await nativeSession(),nativeTimeSession);
  await callback(80006,`cc:${nativeTimeSession.token}:time:1800`,nativeCreator);
  assert.equal((await nativeSession()).draft.startsAt,'2099-11-25T07:00:00Z');
  await message(80007,'Community park',nativeCreator);
  assert.equal((await nativeSession()).step,'chat-review');
  async function nativeAction(updateId,action,value){
    const current=await nativeSession();
    const data=`cc:${current.token}:${action}${value===undefined?'':':'+value}`;
    await callback(updateId,data,nativeCreator);return data;
  }
  await nativeAction(80008,'options');await nativeAction(80009,'reminders');await nativeAction(80010,'reminder',180);
  await nativeAction(80011,'review');
  const nativeCreateCallback=await nativeAction(80012,'create');
  assert.equal(await nativeSession(),null);
  const nativeEvents=(await api('bootstrap',null,nativeCreator)).data.events;
  assert.equal(nativeEvents.length,1);
  const nativeEvent=nativeEvents[0];
  assert.equal(nativeEvent.title,'Native button meetup');
  assert.equal(nativeEvent.startsAt,'2099-11-25T07:00:00Z');
  assert.equal(nativeEvent.timezone,'Australia/Sydney');
  assert.equal(nativeEvent.invitationMode,'tickets');
  assert.equal(nativeEvent.isPublic,false);
  assert.equal(nativeEvent.askPhone,false);
  assert.equal(nativeEvent.askComments,false);
  assert.equal(nativeEvent.qrEnabled,false);
  assert.equal(nativeEvent.requireApproval,false);
  assert.equal(nativeEvent.defaultReminder,180);
  assert.deepEqual(nativeEvent.permissions,{guestList:false,uploadMedia:false,viewMedia:false});
  assert.equal((await api(`events/${nativeEvent.id}`,null,nativeOutsider)).status,403);
  await callback(80013,nativeCreateCallback,nativeCreator);
  assert.equal((await api('bootstrap',null,nativeCreator)).data.events.length,1);
  const nativeCards=telegramCalls.filter(call=>call.params.chat_id===nativeCreator && call.params.reply_markup?.inline_keyboard?.flat().some(button=>button.callback_data?.startsWith('cc:')));
  assert.ok(nativeCards.length>=4);
  assert.ok(nativeCards.every(call=>call.params.reply_markup.inline_keyboard.flat().every(button=>!button.web_app)));
  // Native Location later remains editable through App and does not require a placeholder address.
  const nativeEditInput={date:'2099-11-25',time:'18:00',timezone:'Australia/Sydney'};
  const nativeWithoutAddress=await api(`events/${nativeEvent.id}/schedule`,{...nativeEditInput,location:''},nativeCreator);
  assert.equal(nativeWithoutAddress.status,200);assert.equal(nativeWithoutAddress.data.event.location,'');
  const nativeEditReuse=await api(`events/${nativeEvent.id}/schedule`,{...nativeEditInput,title:'Native event edited in App'},nativeCreator);
  assert.equal(nativeEditReuse.status,200);assert.equal(nativeEditReuse.data.event.location,'');
  assert.equal(nativeEditReuse.data.event.startsAt,nativeEvent.startsAt);
  const nativeAppCopy=await api('events',{...nativeEditInput,title:'App event with location later',description:'',invitationMode:'tickets',requestId:'77712300-0000-4000-8000-000000000001'},nativeCreator);
  assert.equal(nativeAppCopy.status,200,JSON.stringify(nativeAppCopy.data));assert.equal(nativeAppCopy.data.event.location,'');
  // Named invitation management retains links and responses when adding, and durably revokes removals.
  // Hold delivery briefly so notify/silent choices can be checked against exact durable outbox rows.
  const invitationDeliveryOwner='invitation-management-integration';
  let invitationDeliveryLock;
  for(let attempt=0;attempt<80 && !invitationDeliveryLock;attempt++){
    invitationDeliveryLock=await db.prepare('INSERT INTO delivery_lease(id,owner,expires) VALUES (1,?,unixepoch()+3600) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,expires=excluded.expires WHERE delivery_lease.expires<unixepoch() RETURNING owner').bind(invitationDeliveryOwner).first();
    if(!invitationDeliveryLock)await new Promise(resolve=>setTimeout(resolve,25));
  }
  assert.equal(invitationDeliveryLock?.owner,invitationDeliveryOwner);
  const invitationOwner=888123,invitationCohost=888124;
  const managementInput={title:'Invitation management',date:'2099-11-25',time:'18:00',timezone:'Australia/Sydney',location:'Club venue',description:'',invitationMode:'named',oneTimeInvite:false,askPhone:false,askComments:false,qrEnabled:true,defaultReminder:180,permissions:{guestList:false,uploadMedia:false,viewMedia:false},guestNames:'Accepted = 2\nMaybe = 3\nDeclined\nUnanswered = ?',requestId:'88812300-0000-4000-8000-000000000001'};
  const invitationCreated=await api('events',managementInput,invitationOwner);
  assert.equal(invitationCreated.status,200,JSON.stringify(invitationCreated.data));
  const invitationId=invitationCreated.data.event.id;
  const invitationPath=`events/${invitationId}/invitations`;
  const invitationStored=async()=>JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='events' AND id=?").bind(invitationId).first()).data);
  const invitationSession=async uid=>{const row=await db.prepare("SELECT data FROM records WHERE kind='sessions' AND id=?").bind(String(uid)).first();return row?JSON.parse(row.data):null;};
  const invitationView=async (uid=invitationOwner)=>(await api(`events/${invitationId}`,null,uid)).data.event;
  const invitationOutbox=async()=>{const {results}=await db.prepare("SELECT id,method,params FROM outbox ORDER BY rowid").all();return results.map(row=>({...row,params:JSON.parse(row.params)}));};
  let invitationUpdate=90000;
  const managementInvite=name=>invitationCreated.data.event.invitees.find(guest=>guest.name===name);
  const openManagementInvite=async(name,uid)=>message(invitationUpdate++,'/start '+new URL(managementInvite(name).url).searchParams.get('start'),uid);
  const managementResponse=async(uid,status)=>{const guest=(await invitationStored()).guests[uid];await callback(invitationUpdate++,`r:${invitationId}:${status}:${guest?.responseVersion || 0}`,uid);};
  const managementCohost=await api(`events/${invitationId}/cohost/invite`,{version:invitationCreated.data.event.cohostVersion,label:'Guest coordinator'},invitationOwner);
  assert.equal(managementCohost.status,200);
  await message(invitationUpdate++,'/start '+new URL(managementCohost.data.event.cohostInviteUrl).searchParams.get('start'),invitationCohost);
  for(const uid of [888201,888202]){await openManagementInvite('Accepted',uid);await managementResponse(uid,'yes');}
  await openManagementInvite('Maybe',888203);await managementResponse(888203,'maybe');
  await openManagementInvite('Declined',888204);await managementResponse(888204,'no');
  await openManagementInvite('Accepted',888205);
  await callback(invitationUpdate++,`group:${invitationId}:edit:0`,888205);
  const removedCountPicker=await invitationSession(888205);
  assert.equal(removedCountPicker.step,'participants');
  let managedView=await invitationView();
  const acceptedInvite=managedView.invitees.find(guest=>guest.name==='Accepted');
  assert.match(managedView.invitationsVersion,/^[a-f0-9]{16}$/);
  assert.equal(acceptedInvite.status,'mixed');
  assert.deepEqual(acceptedInvite.responseCounts,{yes:2,no:0,maybe:0,later:1});
  assert.deepEqual(acceptedInvite.responses.map(response=>response.id).sort(),[888201,888202,888205]);
  assert.equal(managedView.invitees.find(guest=>guest.name==='Maybe').status,'maybe');
  assert.equal(managedView.invitees.find(guest=>guest.name==='Declined').status,'no');
  assert.equal(managedView.invitees.find(guest=>guest.name==='Unanswered').status,null);
  assert.equal(managedView.counts.participants,4);
  assert.equal((await invitationView(invitationCohost)).invitationsVersion,managedView.invitationsVersion);
  const guestManagementView=(await api(`events/${invitationId}`,null,888201)).data.event;
  assert.equal(guestManagementView.invitees,undefined);assert.equal(guestManagementView.invitationsVersion,undefined);
  const originalInvitations=(await invitationStored()).invitees;
  const addition={guestNames:'New guest = 2!\nLast guest = ?',requestId:'88812300-0000-4000-8000-000000000002',version:managedView.invitationsVersion};
  assert.equal((await api(invitationPath+'/add',addition,888201)).status,400);
  assert.equal((await api(invitationPath+'/add',{...addition,version:'0'.repeat(16)},invitationOwner)).status,400);
  assert.equal((await api(invitationPath+'/add',{...addition,guestNames:'Accepted'},invitationOwner)).status,400);
  assert.deepEqual((await invitationStored()).invitees,originalInvitations);
  const invitationAdded=await api(invitationPath+'/add',addition,invitationCohost);
  assert.equal(invitationAdded.status,200,JSON.stringify(invitationAdded.data));assert.equal(invitationAdded.data.added,2);
  assert.equal(invitationAdded.data.event.invitees.length,6);
  for(const [token,invite] of Object.entries(originalInvitations))assert.deepEqual((await invitationStored()).invitees[token],invite);
  const staleInvitationEdit=await api(`events/${invitationId}/schedule`,{date:managementInput.date,time:managementInput.time,timezone:managementInput.timezone,guestNames:managementInput.guestNames,invitationsVersion:managedView.invitationsVersion},invitationOwner);
  assert.equal(staleInvitationEdit.status,400);assert.equal((await invitationView()).invitees.length,6);
  const additionReplay=await api(invitationPath+'/add',addition,invitationCohost);
  assert.equal(additionReplay.status,200);assert.equal(additionReplay.data.added,0);assert.equal(additionReplay.data.alreadyAdded,true);
  assert.equal((await invitationView()).invitees.length,6);
  managedView=await invitationView();
  const silentRemoval={token:acceptedInvite.token,notify:false,confirm:true,version:managedView.invitationsVersion};
  assert.equal((await api(invitationPath+'/remove',silentRemoval,888201)).status,400);
  assert.equal((await api(invitationPath+'/remove',{...silentRemoval,confirm:false},invitationOwner)).status,400);
  assert.equal((await api(invitationPath+'/remove',{...silentRemoval,notify:'false'},invitationOwner)).status,400);
  assert.equal((await api(invitationPath+'/remove',{...silentRemoval,version:'0'.repeat(16)},invitationOwner)).status,400);
  assert.equal((await api(invitationPath+'/remove',{...silentRemoval,token:'f'.repeat(32)},invitationOwner)).status,400);
  const beforeSilentRows=await invitationOutbox(),beforeSilentIds=new Set(beforeSilentRows.map(row=>row.id));
  const acceptedBeforeRemoval=await invitationStored();
  assert.ok(acceptedBeforeRemoval.reminders[888201]);assert.ok(acceptedBeforeRemoval.reminders[888202]);
  const removedTickets=[acceptedBeforeRemoval.guests[888201].ticket,acceptedBeforeRemoval.guests[888202].ticket];
  const unrelatedInvitationSession={step:'upload',event:nativeEvent.id};
  await db.prepare("INSERT INTO records(kind,id,data) VALUES ('sessions','888202',?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data").bind(JSON.stringify(unrelatedInvitationSession)).run();
  const silentlyRemoved=await api(invitationPath+'/remove',silentRemoval,invitationCohost);
  assert.equal(silentlyRemoved.status,200,JSON.stringify(silentlyRemoved.data));assert.equal(silentlyRemoved.data.removed,true);assert.equal(silentlyRemoved.data.notifyCount,0);
  const silentlyRemovedState=await invitationStored();
  assert.equal(silentlyRemovedState.invitees[acceptedInvite.token],undefined);
  for(const uid of [888201,888202,888205]){
    assert.equal(silentlyRemovedState.guests[uid],undefined);assert.equal(silentlyRemovedState.reminders[uid],undefined);
    assert.deepEqual(await invitationSession(uid),uid===888202?unrelatedInvitationSession:null);
    assert.equal((await api(`events/${invitationId}`,null,uid)).status,403);
    assert.ok(!(await api('bootstrap',null,uid)).data.events.some(event=>event.id===invitationId));
  }
  assert.equal(silentlyRemoved.data.event.counts.yes,0);assert.equal(silentlyRemoved.data.event.counts.participants,0);
  assert.equal((await invitationOutbox()).filter(row=>!beforeSilentIds.has(row.id) && [888201,888202,888205].includes(row.params.chat_id)).length,0);
  for(const code of removedTickets)assert.equal((await api(`events/${invitationId}/ticket-check`,{code},invitationCohost)).data.ticket.valid,false);
  const silentReplay=await api(invitationPath+'/remove',silentRemoval,invitationCohost);
  assert.equal(silentReplay.status,200);assert.equal(silentReplay.data.alreadyRemoved,true);assert.equal(silentReplay.data.notifyCount,0);
  await openManagementInvite('Accepted',888201);await callback(invitationUpdate++,`r:${invitationId}:yes:1`,888201);
  assert.equal((await invitationStored()).guests[888201],undefined);
  assert.equal((await api(`events/${invitationId}`,null,888201)).status,403);
  await callback(invitationUpdate++,`size:${invitationId}:4:${removedCountPicker.countToken}`,888205);
  assert.equal((await invitationStored()).guests[888205],undefined);assert.equal(await invitationSession(888205),null);
  // Notify reaches only accounts which opened this personal link; retries never enqueue it twice.
  managedView=await invitationView();
  const maybeInvite=managedView.invitees.find(guest=>guest.name==='Maybe');
  const notificationRemoval={token:maybeInvite.token,notify:true,confirm:true,version:managedView.invitationsVersion};
  const beforeNotifyIds=new Set((await invitationOutbox()).map(row=>row.id));
  const notifiedRemoval=await api(invitationPath+'/remove',notificationRemoval,invitationOwner);
  assert.equal(notifiedRemoval.status,200);assert.equal(notifiedRemoval.data.notifyCount,1);
  const notifiedRows=(await invitationOutbox()).filter(row=>!beforeNotifyIds.has(row.id));
  assert.equal(notifiedRows.filter(row=>row.method==='sendMessage' && row.params.chat_id===888203).length,1);
  assert.equal(notifiedRows.filter(row=>row.method==='sendMessage' && [888201,888202,888204,888205].includes(row.params.chat_id)).length,0);
  const notificationReplay=await api(invitationPath+'/remove',notificationRemoval,invitationOwner);
  assert.equal(notificationReplay.status,200);assert.equal(notificationReplay.data.notifyCount,0);assert.equal(notificationReplay.data.alreadyRemoved,true);
  assert.equal((await invitationOutbox()).filter(row=>!beforeNotifyIds.has(row.id) && row.method==='sendMessage' && row.params.chat_id===888203).length,1);
  managedView=await invitationView();
  const unopenedInvite=managedView.invitees.find(guest=>guest.name==='Unanswered');
  assert.equal((await api(invitationPath+'/remove',{token:unopenedInvite.token,notify:true,confirm:true,version:managedView.invitationsVersion},invitationOwner)).data.notifyCount,0);
  // Expired response deadlines do not prevent maintenance, but cancelled events and other modes do.
  await db.prepare("UPDATE records SET data=json_set(data,'$.responseDeadline','2020-01-01T00:00:00Z') WHERE kind='events' AND id=?").bind(invitationId).run();
  managedView=await invitationView();
  assert.equal((await api(invitationPath+'/add',{guestNames:'After deadline',requestId:'88812300-0000-4000-8000-000000000003',version:managedView.invitationsVersion},invitationOwner)).status,200);
  const ticketManagement=await api('events',{...managementInput,invitationMode:'tickets',requestId:'88812300-0000-4000-8000-000000000004'},invitationOwner);
  assert.equal(ticketManagement.status,200);
  assert.equal((await api(`events/${ticketManagement.data.event.id}/invitations/add`,{...addition,version:ticketManagement.data.event.invitationsVersion},invitationOwner)).status,400);
  const pastManagement=await api('events',{...managementInput,title:'Finished invitation management',date:'2020-11-25',requestId:'88812300-0000-4000-8000-000000000006'},invitationOwner);
  assert.equal(pastManagement.status,200);
  assert.equal((await api(`events/${pastManagement.data.event.id}/invitations/add`,{...addition,version:pastManagement.data.event.invitationsVersion},invitationOwner)).status,400);
  assert.equal((await api(`events/${pastManagement.data.event.id}/invitations/remove`,{token:pastManagement.data.event.invitees[0].token,notify:false,confirm:true,version:pastManagement.data.event.invitationsVersion},invitationOwner)).status,400);
  assert.equal((await api(`events/${invitationId}/cancel`,{confirm:true},invitationOwner)).status,200);
  managedView=await invitationView();
  assert.equal((await api(invitationPath+'/add',{...addition,requestId:'88812300-0000-4000-8000-000000000005',version:managedView.invitationsVersion},invitationOwner)).status,400);
  assert.equal((await api(invitationPath+'/remove',{token:managedView.invitees[0].token,notify:false,confirm:true,version:managedView.invitationsVersion},invitationOwner)).status,400);
  // The compact invitation tools enforce permissions, optimistic concurrency and
  // idempotency in the Worker, including the notification outbox and private audit.
  const toolsOwner=898123,toolsGuest=898201,toolsOtherGuest=898202,toolsObserver=898203;
  const toolsRequest=n=>'89812300-0000-4000-8000-'+String(n).padStart(12,'0');
  const toolsCreated=await api('events',{...managementInput,title:'Invitation tool integration',guestNames:'Editable = 2\nObserver\nUnopened = ?',requestId:toolsRequest(1)},toolsOwner);
  assert.equal(toolsCreated.status,200,JSON.stringify(toolsCreated.data));
  const toolsId=toolsCreated.data.event.id,toolsPath=`events/${toolsId}/invitations`;
  const toolsStored=async()=>JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='events' AND id=?").bind(toolsId).first()).data);
  const toolsView=async uid=>(await api(`events/${toolsId}`,null,uid??toolsOwner)).data.event;
  const toolsInvite=toolsCreated.data.event.invitees.find(invite=>invite.name==='Editable');
  const toolsObserverInvite=toolsCreated.data.event.invitees.find(invite=>invite.name==='Observer');
  const toolsUnopenedInvite=toolsCreated.data.event.invitees.find(invite=>invite.name==='Unopened');
  let toolsUpdate=98000;
  const toolsOpen=async(invite,uid)=>message(toolsUpdate++,'/start '+new URL(invite.url).searchParams.get('start'),uid);
  await toolsOpen(toolsInvite,toolsGuest);await toolsOpen(toolsInvite,toolsOtherGuest);await toolsOpen(toolsObserverInvite,toolsObserver);
  await callback(toolsUpdate++,`r:${toolsId}:yes:0`,toolsGuest);
  let toolsCurrent=await toolsView();
  assert.equal(toolsCurrent.invitees.find(invite=>invite.token===toolsInvite.token).responses.length,2);
  const trackedHistory=toolsCurrent.invitees.find(invite=>invite.token===toolsInvite.token).history;
  assert.ok(trackedHistory.some(entry=>entry.type==='created'));
  assert.equal(trackedHistory.filter(entry=>entry.type==='opened').length,2);
  assert.ok(trackedHistory.some(entry=>entry.type==='responded' && entry.userId===toolsGuest && entry.status==='yes'));
  const editTool={token:toolsInvite.token,version:toolsCurrent.invitationsVersion,requestId:toolsRequest(2),name:'Edited household',participants:3,participantMode:'preset'};
  const responseTool={token:toolsInvite.token,version:toolsCurrent.invitationsVersion,requestId:toolsRequest(3),userId:toolsGuest,status:'maybe',notify:false};
  const revokeTool={token:toolsInvite.token,version:toolsCurrent.invitationsVersion,requestId:toolsRequest(4),confirm:true,notify:false};
  const deleteTool={token:toolsInvite.token,version:toolsCurrent.invitationsVersion,requestId:toolsRequest(5),confirm:true};
  const beforeDeniedTools=await toolsStored(),beforeDeniedToolIds=new Set((await invitationOutbox()).map(row=>row.id));
  for(const [action,input] of [['edit',editTool],['response',responseTool],['revoke',revokeTool],['delete',deleteTool]])assert.equal((await api(toolsPath+'/'+action,input,toolsObserver)).status,400);
  assert.deepEqual(await toolsStored(),beforeDeniedTools,'A guest cannot mutate invitation settings, responses or the private audit.');
  assert.equal((await invitationOutbox()).filter(row=>!beforeDeniedToolIds.has(row.id)).length,0);
  const observerBefore=await toolsView(toolsObserver);
  assert.equal(observerBefore.invitees,undefined);assert.equal(observerBefore.revokedInvitees,undefined);assert.equal(observerBefore.invitationHistory,undefined);
  assert.equal((await api(toolsPath+'/delete',deleteTool,toolsOwner)).status,400,'Deleting an active invitation must require revocation first.');
  assert.equal((await api(toolsPath+'/edit',{...editTool,version:'0'.repeat(16)},toolsOwner)).status,400);
  await db.prepare("INSERT INTO records(kind,id,data) VALUES ('sessions',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data").bind(String(toolsGuest),JSON.stringify({event:toolsId,step:'comment',response:{...(await toolsStored()).guests[toolsGuest]}})).run();
  const editedTool=await api(toolsPath+'/edit',editTool,toolsOwner);
  assert.equal(editedTool.status,200,JSON.stringify(editedTool.data));assert.equal(editedTool.data.edited,true);
  const editedInvite=editedTool.data.event.invitees.find(invite=>invite.token===toolsInvite.token);
  assert.equal(editedInvite.url,toolsInvite.url);assert.equal(editedInvite.name,'Edited household');assert.equal(editedInvite.participants,3);
  assert.equal(editedInvite.participantMode,null);assert.ok(editedInvite.history.some(entry=>entry.type==='edited'));
  for(const uid of [toolsGuest,toolsOtherGuest])assert.equal((await toolsStored()).guests[uid].name,'Edited household');
  assert.equal((await toolsStored()).guests[toolsGuest].participants,3);assert.equal(await invitationSession(toolsGuest),null);
  assert.equal((await api(toolsPath+'/edit',editTool,toolsOwner)).data.alreadyApplied,true);
  toolsCurrent=await toolsView();
  assert.equal((await api(toolsPath+'/response',{...responseTool,version:toolsCurrent.invitationsVersion,userId:undefined},toolsOwner)).status,400,'Reusable links need an explicit guest response.');
  assert.equal((await api(toolsPath+'/response',{...responseTool,token:toolsUnopenedInvite.token,version:toolsCurrent.invitationsVersion,userId:899999},toolsOwner)).status,400,'Unopened links must not invent Telegram guests.');
  const silentResponse={...responseTool,version:toolsCurrent.invitationsVersion};
  const beforeSilentToolIds=new Set((await invitationOutbox()).map(row=>row.id));
  const silentlyChanged=await api(toolsPath+'/response',silentResponse,toolsOwner);
  assert.equal(silentlyChanged.status,200,JSON.stringify(silentlyChanged.data));assert.equal(silentlyChanged.data.changed,true);assert.equal(silentlyChanged.data.notifyCount,0);
  assert.equal((await toolsStored()).guests[toolsGuest].status,'maybe');assert.equal((await toolsStored()).guests[toolsOtherGuest].status,'later');
  assert.equal((await invitationOutbox()).filter(row=>!beforeSilentToolIds.has(row.id)).length,0,'Silent response changes must not enqueue any Telegram messages.');
  const silentToolReplay=await api(toolsPath+'/response',silentResponse,toolsOwner);
  assert.equal(silentToolReplay.status,200);assert.equal(silentToolReplay.data.alreadyApplied,true);assert.equal(silentToolReplay.data.notifyCount,0);
  toolsCurrent=await toolsView();
  const notifiedResponse={...responseTool,status:'no',notify:true,version:toolsCurrent.invitationsVersion,requestId:toolsRequest(6)};
  const beforeNotifiedToolIds=new Set((await invitationOutbox()).map(row=>row.id));
  const notifiedTool=await api(toolsPath+'/response',notifiedResponse,toolsOwner);
  assert.equal(notifiedTool.status,200,JSON.stringify(notifiedTool.data));assert.equal(notifiedTool.data.notifyCount,1);
  const notifiedToolRows=async()=>(await invitationOutbox()).filter(row=>!beforeNotifiedToolIds.has(row.id));
  assert.equal((await notifiedToolRows()).length,1);assert.equal((await notifiedToolRows())[0].params.chat_id,toolsGuest);
  assert.match((await notifiedToolRows())[0].params.text,/organiser recorded.*Declined/);
  const notifiedToolReplay=await api(toolsPath+'/response',notifiedResponse,toolsOwner);
  assert.equal(notifiedToolReplay.status,200);assert.equal(notifiedToolReplay.data.alreadyApplied,true);assert.equal(notifiedToolReplay.data.notifyCount,0);
  assert.equal((await notifiedToolRows()).length,1,'A repeated request must never enqueue the notification twice.');
  assert.equal((await api(toolsPath+'/response',{...notifiedResponse,requestId:toolsRequest(7)},toolsOwner)).status,400,'Fresh requests cannot reuse a stale version.');
  toolsCurrent=await toolsView();
  const acceptedTool=await api(toolsPath+'/response',{...responseTool,status:'yes',participants:3,version:toolsCurrent.invitationsVersion,requestId:toolsRequest(8)},toolsOwner);
  assert.equal(acceptedTool.status,200,JSON.stringify(acceptedTool.data));assert.equal(acceptedTool.data.notifyCount,0);
  const toolsTicket=(await toolsStored()).guests[toolsGuest].ticket;
  assert.equal((await api(`events/${toolsId}/ticket-check`,{code:toolsTicket},toolsOwner)).data.ticket.valid,true);
  // Private phone/payment fields remain in the archive without entering its public timeline.
  const privateToolState=await toolsStored();
  Object.assign(privateToolState.guests[toolsGuest],{phone:'fictional-private-phone',payment:{status:'refunded',order:'fictional-refunded-order',amount:17}});
  await db.prepare("UPDATE records SET data=? WHERE kind='events' AND id=?").bind(JSON.stringify(privateToolState),toolsId).run();
  const toolsCheckedIn=await api(`events/${toolsId}/ticket-check`,{code:toolsTicket,checkIn:true},toolsOwner);
  assert.equal(toolsCheckedIn.status,200);assert.equal(toolsCheckedIn.data.ticket.valid,true);
  toolsCurrent=await toolsView();
  const beforeCheckedInChange=await toolsStored(),beforeCheckedInIds=new Set((await invitationOutbox()).map(row=>row.id));
  assert.equal((await api(toolsPath+'/response',{...responseTool,status:'no',notify:true,version:toolsCurrent.invitationsVersion,requestId:toolsRequest(10)},toolsOwner)).status,400);
  assert.equal((await api(toolsPath+'/edit',{...editTool,participants:4,version:toolsCurrent.invitationsVersion,requestId:toolsRequest(11)},toolsOwner)).status,400);
  assert.deepEqual(await toolsStored(),beforeCheckedInChange,'Check-in prevents RSVP or attendance changes.');
  assert.equal((await invitationOutbox()).filter(row=>!beforeCheckedInIds.has(row.id)).length,0);
  toolsCurrent=await toolsView();
  const currentRevoke={...revokeTool,version:toolsCurrent.invitationsVersion};
  const beforeRevokeToolIds=new Set((await invitationOutbox()).map(row=>row.id));
  const revokedTool=await api(toolsPath+'/revoke',currentRevoke,toolsOwner);
  assert.equal(revokedTool.status,200,JSON.stringify(revokedTool.data));assert.equal(revokedTool.data.revoked,true);assert.equal(revokedTool.data.notifyCount,0);
  assert.equal(revokedTool.data.event.invitees.some(invite=>invite.token===toolsInvite.token),false);
  const revokedToolDto=revokedTool.data.event.revokedInvitees.find(invite=>invite.token===toolsInvite.token);
  assert.equal(revokedToolDto.url,null);assert.equal(revokedToolDto.canNotify,false);assert.equal(revokedToolDto.canChangeResponse,false);
  assert.ok(revokedToolDto.history.some(entry=>entry.type==='revoked'));assert.doesNotMatch(JSON.stringify(revokedToolDto.history),/fictional-private-phone|fictional-refunded-order/);
  assert.equal((await invitationOutbox()).filter(row=>!beforeRevokeToolIds.has(row.id)).length,0);
  for(const uid of [toolsGuest,toolsOtherGuest]){
    assert.equal((await toolsStored()).guests[uid],undefined);assert.equal((await toolsStored()).reminders?.[uid],undefined);
    assert.equal((await api(`events/${toolsId}`,null,uid)).status,403);
  }
  assert.equal((await api(`events/${toolsId}/ticket-check`,{code:toolsTicket},toolsOwner)).data.ticket.valid,false);
  assert.equal((await api(`events/${toolsId}/ticket`,{},toolsGuest)).status,400);
  await toolsOpen(toolsInvite,toolsGuest);assert.equal((await toolsStored()).guests[toolsGuest],undefined);
  const observerAfter=await toolsView(toolsObserver);assert.equal(observerAfter.revokedInvitees,undefined);assert.equal(observerAfter.invitees,undefined);
  assert.equal((await api(toolsPath+'/revoke',currentRevoke,toolsOwner)).data.alreadyApplied,true);
  toolsCurrent=await toolsView();
  const currentDelete={...deleteTool,version:toolsCurrent.invitationsVersion};
  const deletedTool=await api(toolsPath+'/delete',currentDelete,toolsOwner);
  assert.equal(deletedTool.status,200,JSON.stringify(deletedTool.data));assert.equal(deletedTool.data.deleted,true);
  assert.equal(deletedTool.data.event.revokedInvitees.some(invite=>invite.token===toolsInvite.token),false);
  const deletedToolState=await toolsStored();
  assert.ok(deletedToolState.removedInvitations[toolsInvite.token].deletedAt);
  assert.equal(deletedToolState.removedInvitations[toolsInvite.token].responses[toolsGuest].phone,'fictional-private-phone');
  assert.equal(deletedToolState.removedInvitations[toolsInvite.token].responses[toolsGuest].payment.order,'fictional-refunded-order');
  assert.equal(deletedToolState.removedInvitations[toolsInvite.token].responses[toolsGuest].ticket,toolsTicket);
  assert.equal(deletedToolState.checkIns[toolsTicket].userId,toolsGuest);assert.equal(deletedToolState.checkIns[toolsTicket].participants,3);
  assert.equal(deletedToolState.invitationHistory[toolsInvite.token].filter(entry=>entry.type==='deleted').length,1);
  assert.equal((await api(toolsPath+'/delete',currentDelete,toolsOwner)).data.alreadyApplied,true);
  assert.equal((await toolsStored()).invitationHistory[toolsInvite.token].filter(entry=>entry.type==='deleted').length,1);
  toolsCurrent=await toolsView();
  const notifiedRevoke={...revokeTool,token:toolsObserverInvite.token,notify:true,version:toolsCurrent.invitationsVersion,requestId:toolsRequest(9)};
  const beforeNotifyRevokeIds=new Set((await invitationOutbox()).map(row=>row.id));
  const notifiedRevocation=await api(toolsPath+'/revoke',notifiedRevoke,toolsOwner);
  assert.equal(notifiedRevocation.status,200);assert.equal(notifiedRevocation.data.notifyCount,1);
  assert.equal((await api(toolsPath+'/revoke',notifiedRevoke,toolsOwner)).data.alreadyApplied,true);
  const notifyRevokeRows=(await invitationOutbox()).filter(row=>!beforeNotifyRevokeIds.has(row.id));
  assert.equal(notifyRevokeRows.length,1);assert.equal(notifyRevokeRows[0].params.chat_id,toolsObserver);assert.match(notifyRevokeRows[0].params.text,/revoked/);
  // Fixed named counts survive create/edit/add; guests cannot use stale or forged count controls.
  const fixedOwner=890123,fixedGuestId=890201,flexibleGuestId=890202;
  const fixedInput={...managementInput,title:'Fixed attendee invitations',guestNames:'Fixed Guest = 2*\nFlexible Guest = 2',requestId:'89012300-0000-4000-8000-000000000001'};
  const fixedCreated=await api('events',fixedInput,fixedOwner);
  assert.equal(fixedCreated.status,200,JSON.stringify(fixedCreated.data));
  const fixedId=fixedCreated.data.event.id,fixedPath=`events/${fixedId}`;
  const fixedInvite=fixedCreated.data.event.invitees.find(guest=>guest.name==='Fixed Guest');
  assert.equal(fixedInvite.participantMode,'fixed');assert.equal(fixedInvite.participants,2);
  const fixedEdited=await api(fixedPath+'/schedule',{...fixedInput,title:'Edited fixed attendee invitations',invitationsVersion:fixedCreated.data.event.invitationsVersion},fixedOwner);
  assert.equal(fixedEdited.status,200,JSON.stringify(fixedEdited.data));
  assert.equal(fixedEdited.data.event.invitees.find(guest=>guest.name==='Fixed Guest').url,fixedInvite.url);
  assert.equal(fixedEdited.data.event.invitees.find(guest=>guest.name==='Fixed Guest').participantMode,'fixed');
  const fixedAdded=await api(fixedPath+'/invitations/add',{guestNames:'Added Fixed Guest = 3*',requestId:'89012300-0000-4000-8000-000000000002',version:fixedEdited.data.event.invitationsVersion},fixedOwner);
  assert.equal(fixedAdded.status,200,JSON.stringify(fixedAdded.data));
  const addedFixedInvite=fixedAdded.data.event.invitees.find(guest=>guest.name==='Added Fixed Guest');
  assert.equal(addedFixedInvite.participantMode,'fixed');assert.equal(addedFixedInvite.participants,3);
  assert.equal(fixedAdded.data.event.invitees.find(guest=>guest.name==='Fixed Guest').url,fixedInvite.url);
  const fixedRecord=async()=>JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='events' AND id=?").bind(fixedId).first()).data);
  let fixedUpdate=95000;
  const openFixedInvite=async(invite,uid)=>message(fixedUpdate++,'/start '+new URL(invite.url).searchParams.get('start'),uid);
  const fixedCards=async uid=>(await invitationOutbox()).filter(row=>row.method==='sendMessage' && row.params.chat_id===uid && row.params.reply_markup?.inline_keyboard?.flat().some(button=>button.callback_data?.includes(':'+fixedId)));
  const countButtons=card=>card.params.reply_markup.inline_keyboard.flat().filter(button=>button.callback_data?.startsWith(`group:${fixedId}:`));
  await openFixedInvite(fixedInvite,fixedGuestId);
  let fixedCard=(await fixedCards(fixedGuestId)).at(-1);
  assert.equal(countButtons(fixedCard).length,0);
  const countEntity=fixedCard.params.entities.find(entity=>entity.type==='bold');
  assert.ok(countEntity);assert.match(fixedCard.params.text.slice(countEntity.offset,countEntity.offset+countEntity.length),/^2 (?:people|places)$/);
  await callback(fixedUpdate++,`group:${fixedId}:edit:0`,fixedGuestId);
  assert.equal(await countSession(fixedGuestId),null);
  await callback(fixedUpdate++,`r:${fixedId}:yes:0`,fixedGuestId);
  let fixedGuest=(await fixedRecord()).guests[fixedGuestId];
  assert.equal(fixedGuest.status,'yes');assert.equal(fixedGuest.participants,2);assert.equal(await countSession(fixedGuestId),null);
  assert.equal((await api(fixedPath,null,fixedGuestId)).data.event.participants,2);
  const fixedTicket=fixedGuest.ticket;
  await callback(fixedUpdate++,`group:${fixedId}:edit:${fixedGuest.responseVersion}`,fixedGuestId);
  await callback(fixedUpdate++,`size:${fixedId}:9:forged-token`,fixedGuestId);
  fixedGuest=(await fixedRecord()).guests[fixedGuestId];
  assert.equal(fixedGuest.participants,2);assert.equal(fixedGuest.ticket,fixedTicket);assert.equal(await countSession(fixedGuestId),null);
  fixedCard=(await fixedCards(fixedGuestId)).at(-1);assert.equal(countButtons(fixedCard).length,0);
  // Editable presets show their actual selected size on the button, including after acceptance.
  const flexibleInvite=fixedCreated.data.event.invitees.find(guest=>guest.name==='Flexible Guest');
  await openFixedInvite(flexibleInvite,flexibleGuestId);
  assert.match(countButtons((await fixedCards(flexibleGuestId)).at(-1))[0].text,/^2 people/);
  await callback(fixedUpdate++,`group:${fixedId}:edit:0`,flexibleGuestId);
  const flexiblePicker=await countSession(flexibleGuestId);assert.equal(flexiblePicker.step,'participants');
  await callback(fixedUpdate++,`size:${fixedId}:3:${flexiblePicker.countToken}`,flexibleGuestId);
  assert.equal((await fixedRecord()).guests[flexibleGuestId].participants,3);
  assert.match(countButtons((await fixedCards(flexibleGuestId)).at(-1))[0].text,/^3 people/);
  await callback(fixedUpdate++,`r:${fixedId}:yes:${(await fixedRecord()).guests[flexibleGuestId].responseVersion}`,flexibleGuestId);
  assert.match(countButtons((await fixedCards(flexibleGuestId)).at(-1))[0].text,/^3 people/);
  assert.equal((await api(fixedPath,null,flexibleGuestId)).data.event.participants,3);
  assert.equal((await api(fixedPath,null,fixedOwner)).data.event.counts.participants,5);
  await db.prepare('DELETE FROM delivery_lease WHERE owner=?').bind(invitationDeliveryOwner).run();
  // Photo-only collections use the same durable records and media transport, with separate role grants.
  const photoOwner=880101,photoViewer=880102,photoContributor=880103;
  const photoInput={title:'Fictional shared holiday',showUploaders:false,requestId:'ff880101-aaaa-aaaa-aaaa-aaaaaaaaaaaa'};
  const photoMade=await api('collections',photoInput,photoOwner);
  assert.equal(photoMade.status,200);assert.equal(photoMade.data.event.kind,'photos');
  const photoId=photoMade.data.event.id;
  assert.equal((await api('collections',photoInput,photoOwner)).data.event.id,photoId);
  const photoRecord=async()=>JSON.parse((await db.prepare("SELECT data FROM records WHERE kind='events' AND id=?").bind(photoId).first()).data);
  const photos=await photoRecord();
  assert.equal(photos.showUploaders,false);
  const photoSettingsPath=`collections/${photoId}/settings`;
  assert.equal((await api(photoSettingsPath,{showUploaders:true},photoViewer)).status,400);
  assert.equal((await api(photoSettingsPath,{showUploaders:'false'},photoOwner)).status,400);
  assert.deepEqual(photos.guests,{});assert.equal(photos.startsAt,undefined);assert.equal(photos.isPublic,false);
  assert.equal((await api(`events/${photoId}/gallery`,null,photoViewer)).status,403);
  await message(880101,'/start p_'+photos.viewToken,photoViewer);
  let photoGallery=await api(`events/${photoId}/gallery`,null,photoViewer);
  assert.equal(photoGallery.status,200);assert.equal(photoGallery.data.canUpload,false);
  assert.equal(photoGallery.data.galleryUrl,photoMade.data.event.photoLinks.viewer);
  assert.ok(!JSON.stringify(photoGallery.data).includes(photos.uploadToken));
  await callback(880102,`media-add:${photoId}`,photoViewer);
  await message(880103,'',photoViewer,{photo:[{file_id:'fictional-denied-upload',file_size:100}]});
  assert.equal((await photoRecord()).media.length,0);
  await message(880104,'/start u_'+photos.uploadToken,photoContributor);
  assert.equal((await api(`events/${photoId}/gallery`,null,photoContributor)).data.canUpload,true);
  await callback(880105,`media-add:${photoId}`,photoContributor);
  await message(880106,'',photoContributor,{photo:[{file_id:'fictional-collection-photo',file_size:100}]});
  assert.equal((await photoRecord()).media.length,1);assert.deepEqual((await photoRecord()).guests,{});
  assert.equal((await api(`events/${photoId}/gallery`,null,photoViewer)).data.media.length,1);
  assert.equal((await api(`events/${photoId}/gallery`,null,photoViewer)).data.media[0].name,null);
  assert.equal((await api(photoSettingsPath,{showUploaders:true},photoOwner)).status,200);
  assert.equal((await api(`events/${photoId}/gallery`,null,photoViewer)).data.media[0].name,'Tester');
  await callback(880107,`photo-names:${photoId}`,photoContributor);assert.equal((await photoRecord()).showUploaders,true);
  await callback(880108,`photo-names:${photoId}`,photoOwner);assert.equal((await photoRecord()).showUploaders,false);
  assert.equal((await photoRecord()).media[0].name,'Tester');
  const privatePhotos=(await api('bootstrap',null,photoOwner)).data.events.find(e=>e.id===photoId);
  assert.ok(privatePhotos.photoLinks.viewer);assert.ok(privatePhotos.photoLinks.contributor);
  assert.equal((await api(`events/${photoId}/delete`,{confirm:true},photoOwner)).status,200);
  assert.equal((await api(`events/${photoId}/gallery`,null,photoViewer)).status,403);
  console.log('Worker integration passed: compact invitation tools, private history and archives, edits, response changes, revocation/deletion and idempotent notifications; fixed personal attendee counts and live count button captions, invitation response summaries, add/revoke with notify or silent removal, exact durable notifications, native button event creation, profiles, private photos, ticket bookings, private expiring check-in codes and legacy QR compatibility, personal RSVP links, multiple tagged co-host links and isolated revocation, legacy co-host migration, approvals, payments, durable refunds and media. Telegram mocked.');
} finally { await mf.dispose(); }
await checkTestAccess();
await checkGuestMessages();
