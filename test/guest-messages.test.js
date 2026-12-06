import test from 'node:test';
import assert from 'node:assert/strict';
import {Bot} from '../src/bot.js';
import {broadcastRecipients,broadcastReceipt,broadcastHistory,broadcastDeliveryResult,broadcastDeliveryAllowed,broadcastOptions,prepareBroadcast,undoBroadcast} from '../src/guest-messages.js';

function fixture(){
  const e={id:'0123456789abcdef',title:'Fictional gathering',owner:1,invitationMode:'legacy',guests:{2:{status:'yes',name:'A'},3:{status:'no',name:'B'},4:{status:'maybe',name:'C'},5:{status:'later',responseRecorded:true,name:'D'},6:{status:'later',name:'E'}},permissions:{guestList:true},media:[]};
  const data={events:{[e.id]:e},sessions:{},preferences:{}},calls=[];
  const bot=new Bot({data},async(method,params)=>{calls.push({method,...params});return method==='copyMessage' || params.__broadcast ? {message_id:calls.length}:{};},'fictionalBot');
  const cb=(id,action)=>bot.handle({callback_query:{from:{id},data:action}});
  const msg=(id,text,extra={})=>bot.handle({message:{from:{id},chat:{id,type:'private'},message_id:99,text,...extra}});
  return {e,data,calls,bot,cb,msg};
}
test('empty message prompt keeps send and cancel controls available',async()=>{
  const f=fixture();await f.cb(1,`bm:${f.e.id}`);const token=f.data.sessions[1].token;
  assert.match(f.calls.at(-2).text,/Choose recipient categories below\./);
  assert.equal(f.calls.at(-1).text,'Write your message or attach files. When finished, press Send message.');
  assert.ok(f.calls.at(-1).reply_markup.keyboard);
  await f.cb(1,`bm-send:${f.e.id}:${token}`);
  const prompt=f.calls.at(-1);assert.equal(prompt.text,'Write your message or attach files first. Then press Send message.');
  assert.deepEqual(prompt.reply_markup.keyboard[0].map(b=>b.text),['📨 Send message','✖ Cancel']);
  assert.equal(prompt.reply_markup.inline_keyboard,undefined);
  await f.msg(1,'Example message');await f.msg(1,'📨 Send message');
  assert.equal(f.calls.filter(c=>c.method==='copyMessage').length,2);
  assert.equal(f.calls.some(c=>c.reply_markup?.keyboard?.[0]?.some(b=>b.text==='➕ Create')),true);
  assert.equal(f.data.sessions[1],undefined);
  assert.ok(f.calls.some(c=>c.__broadcastNotice && c.reply_markup?.keyboard?.[0]?.some(b=>b.text==='➕ Create')));
});

test('composer reply keyboard cancels without sending its button text',async()=>{
  const f=fixture();await f.cb(1,`bm:${f.e.id}`);
  assert.equal(f.calls.some(c=>c.reply_markup?.keyboard?.[0]?.[0]?.text==='📨 Send message'),true);
  await f.msg(1,'Draft');await f.msg(1,'✖ Cancel');
  assert.equal(f.data.sessions[1],undefined);
  assert.equal(f.calls.some(c=>c.method==='copyMessage'),false);
  assert.equal(f.calls.some(c=>c.reply_markup?.keyboard?.[0]?.some(b=>b.text==='➕ Create')),true);
});

test('recipient selection edits the original message and shows red crosses for unselected groups',async()=>{
  const f=fixture();await f.cb(1,`bm:${f.e.id}`);const token=f.data.sessions[1].token;
  const count=f.calls.filter(c=>c.method==='sendMessage').length;
  const toggle=key=>f.bot.handle({callback_query:{from:{id:1},message:{message_id:123,chat:{id:1}},data:`bm-group:${f.e.id}:${key}:${token}`}});
  await toggle('no');let edited=f.calls.at(-1);
  assert.equal(edited.method,'editMessageText');assert.equal(edited.message_id,123);
  assert.equal(f.calls.filter(c=>c.method==='sendMessage').length,count);
  let labels=edited.reply_markup.inline_keyboard.flat().filter(b=>b.callback_data.startsWith('bm-group:')).map(b=>b.text);
  assert.ok(labels.includes('✅ Rejected (1)'));assert.ok(labels.includes('❌ Maybe (1)'));assert.ok(labels.includes('❌ All'));
  await toggle('all');labels=f.calls.at(-1).reply_markup.inline_keyboard.flat().filter(b=>b.callback_data.startsWith('bm-group:')).map(b=>b.text);assert.ok(labels.every(label=>label.startsWith('✅')));
  await toggle('all');labels=f.calls.at(-1).reply_markup.inline_keyboard.flat().filter(b=>b.callback_data.startsWith('bm-group:')).map(b=>b.text);assert.ok(labels.every(label=>label.startsWith('❌')));
  assert.equal(f.calls.filter(c=>c.method==='sendMessage').length,count);
});

test('messaging defaults to accepted and isolates each response group including unanswered',async()=>{
  const f=fixture();
  for(const [group,id] of [['yes',2],['no',3],['maybe',4],['later',5],['unanswered',6]])assert.deepEqual(broadcastRecipients(f.e,[group]),[id]);
  await f.cb(1,`bm:${f.e.id}`);
  assert.deepEqual(f.data.sessions[1].groups,['yes']);
  await f.msg(1,'Example message');
  assert.equal(f.calls.some(c=>c.method==='copyMessage'),false);
  const token=f.data.sessions[1].token;
  await f.cb(1,`bm-send:${f.e.id}:${token}`);
  assert.deepEqual(f.calls.filter(c=>c.method==='copyMessage').map(c=>c.chat_id),[2,1]);
  const n=f.calls.length;await f.cb(1,`bm-send:${f.e.id}:${token}`);
  assert.equal(f.calls.slice(n).some(c=>c.method==='copyMessage'),false);
  await f.cb(1,`bm-undo:${token}`);
  assert.equal(f.calls.filter(c=>c.method==='deleteMessage').length,4);
  const before=f.calls.length;await f.cb(1,`bm-undo:${token}`);
  assert.equal(f.calls.slice(before).some(c=>c.method==='deleteMessage'),false);
});
test('creator-only controls reject guests and co-hosts; cancelling a draft sends nothing',async()=>{
  const f=fixture();f.e.cohost={id:3};
  for(const id of [2,3]){await f.cb(id,`bm:${f.e.id}`);assert.equal(f.data.sessions[id],undefined);}
  await f.cb(1,`bm:${f.e.id}`);await f.cb(1,`bm-group:${f.e.id}:all:${f.data.sessions[1].token}`);
  assert.deepEqual(new Set(f.data.sessions[1].groups),new Set(['yes','no','maybe','later','unanswered']));
  await f.msg(1,undefined,{photo:[{file_id:'fictional-photo'}]});
  await f.cb(1,`bm-cancel:${f.e.id}:${f.data.sessions[1].token}`);
  assert.equal(f.data.sessions[1],undefined);assert.equal(f.calls.some(c=>c.method==='copyMessage'),false);
});
test('undo is owner-scoped, expires after five minutes, and deletes deliveries racing with undo',async(t)=>{
  const f=fixture();t.mock.timers.enable({apis:['Date'],now:1000000});
  await f.cb(1,`bm:${f.e.id}`);await f.msg(1,'Test');const token=f.data.sessions[1].token;
  await f.cb(1,`bm-send:${f.e.id}:${token}`);
  await f.cb(2,`bm-undo:${token}`);assert.equal(f.data.preferences[1].broadcasts[token].undone,false);
  await f.cb(1,`bm-undo:${token}`);
  await broadcastReceipt(f.bot,1,token,2,12345);
  assert.equal(f.calls.at(-1).method,'deleteMessage');assert.equal(f.calls.at(-1).message_id,12345);
  await f.cb(1,`bm:${f.e.id}`);await f.msg(1,'Another');const next=f.data.sessions[1].token;
  await f.cb(1,`bm-send:${f.e.id}:${next}`);t.mock.timers.tick(300001);
  await f.cb(1,`bm-undo:${next}`);assert.match(f.calls.at(-1).text,/window has ended/);
  assert.equal(f.data.preferences[1].broadcasts[next].undone,false);
});

test('history counts complete deliveries instead of partial messages, preserves old history and records deletion results',async()=>{
  const f=fixture();
  f.data.preferences[1]={broadcasts:{old:{event:f.e.id,count:1,undoUntil:Date.now()-86400000*3,receipts:[]}}};
  await f.cb(1,`bm:${f.e.id}`);await f.msg(1,'Example announcement');const token=f.data.sessions[1].token;
  await f.cb(1,`bm-send:${f.e.id}:${token}`);
  let history=broadcastHistory(f.data,1,f.e.id);assert.equal(history.length,2);
  assert.equal(history[0].preview,'Example announcement');assert.equal(history[0].delivered,1);assert.equal(history[1].delivered,null);
  const record=f.data.preferences[1].broadcasts[token];record.count=3;record.receipts.push({key:'3:900',chatId:3,messageId:900});
  broadcastDeliveryResult(f.data,1,token,4,{ok:false,error_code:403});
  history=broadcastHistory(f.data,1,f.e.id);assert.equal(history[0].delivered,1);assert.equal(history[0].pending,1);assert.equal(history[0].failed,1);
  await undoBroadcast(f.bot,1,token,true);
  broadcastDeliveryResult(f.data,1,token,3,{ok:true},900);
  assert.equal(broadcastHistory(f.data,1,f.e.id)[0].deleted,1);
  assert.equal(broadcastHistory(f.data,2,f.e.id).length,0);
});

test('history deletion works after five-minute undo until Telegram deletion limit',async(t)=>{
  const f=fixture();t.mock.timers.enable({apis:['Date'],now:1000000});
  await f.cb(1,`bm:${f.e.id}`);await f.msg(1,'Example');const token=f.data.sessions[1].token;await f.cb(1,`bm-send:${f.e.id}:${token}`);
  t.mock.timers.tick(3600000);await f.cb(1,`bm-undo:${token}`);
  assert.equal(f.data.preferences[1].broadcasts[token].undone,false);
  assert.equal(broadcastHistory(f.data,1,f.e.id)[0].canDelete,true);
  await undoBroadcast(f.bot,1,token,true);assert.equal(f.data.preferences[1].broadcasts[token].undone,true);
  await f.cb(1,`bm:${f.e.id}`);await f.msg(1,'Another');const next=f.data.sessions[1].token;await f.cb(1,`bm-send:${f.e.id}:${next}`);
  t.mock.timers.tick(48*3600000);await undoBroadcast(f.bot,1,next,true);
  assert.equal(f.data.preferences[1].broadcasts[next].undone,false);
  assert.match(f.calls.at(-1).text,/48 hours/);
});

test('pre-event reminder menu and delivery enforce the exact start cutoff and reschedule',async(t)=>{
  const f=fixture();t.mock.timers.enable({apis:['Date'],now:1000000});
  f.e.startsAt=new Date(Date.now()+10000).toISOString();
  assert.equal(broadcastOptions(f.e).reminder,true);
  await f.cb(1,`bm:${f.e.id}`);const {token}=f.data.sessions[1];
  await f.cb(1,`bm-type:${f.e.id}:reminder:${token}`);
  await f.cb(1,`bm-send:${f.e.id}:${token}`);
  const outbound=f.calls.filter(c=>c.__broadcast);
  assert.deepEqual(outbound.map(c=>c.chat_id),[2,1]);
  assert.ok(outbound.every(c=>c.reply_markup.inline_keyboard[0][0].callback_data===`v:${f.e.id}`));
  const [history]=broadcastHistory(f.data,1,f.e.id);
  assert.equal(history.count,1);assert.equal(history.delivered,1);assert.equal(history.sample,'delivered');
  assert.equal(broadcastDeliveryAllowed(f.data,1,token,1),true);
  t.mock.timers.tick(10000);
  assert.equal(broadcastOptions(f.e).reminder,false);
  assert.equal(broadcastDeliveryAllowed(f.data,1,token,2),false);
  assert.throws(()=>prepareBroadcast(f.bot,1,f.e,{type:'reminder',groups:['yes'],items:[]}),/before the event starts/);
  f.e.startsAt=new Date(Date.now()+10000).toISOString();
  assert.equal(broadcastDeliveryAllowed(f.data,1,token,1),false);
});

test('photo buttons never grant access and viewing and adding remain separate',async()=>{
  const f=fixture();
  f.e.permissions.viewMedia=true;
  f.e.mediaRevokedUsers={3:true};
  const draft={groups:['yes','no'],items:[],type:'view'};
  const view=prepareBroadcast(f.bot,1,f.e,draft);
  assert.deepEqual(view.recipients,[2]);
  assert.match(view.extra[0][0].url,/\?startapp=gallery_/);
  assert.throws(()=>prepareBroadcast(f.bot,1,f.e,{...draft,type:'add'}),/not enabled/);
  f.e.permissions.uploadMedia=true;
  const add=prepareBroadcast(f.bot,1,f.e,{...draft,type:'add'});
  assert.match(add.extra[0][0].url,/\?start=a_/);
  assert.doesNotMatch(add.extra[0][0].url,/\?start=u_/);
  assert.equal(broadcastOptions({...f.e,kind:'photos'}).view,false);
  for(const link of ['javascript:alert(1)','http://example.test/','https://user:pass@example.test/','https://t.me/fictionalBot?start=u_fictional']){
    assert.throws(()=>prepareBroadcast(f.bot,1,f.e,{...draft,type:'link',link}),/HTTPS|private access/);
  }
  assert.equal(prepareBroadcast(f.bot,1,f.e,{...draft,type:'link',link:'https://example.test/event'}).extra[0][0].url,'https://example.test/event');
});

test('chat toggles independent controls and attaches only enabled buttons directly to the copied custom text',async()=>{
  const f=fixture();f.e.permissions={viewMedia:true,uploadMedia:true};
  await f.cb(1,'bm:'+f.e.id);const {token}=f.data.sessions[1];
  const toggle=key=>f.bot.handle({callback_query:{from:{id:1},message:{message_id:123,chat:{id:1}},data:['bm-type',f.e.id,key,token].join(':')}});
  await f.msg(1,'My exact custom text');
  await toggle('view');
  assert.ok(f.calls.at(-1).reply_markup.inline_keyboard.flat().some(b=>b.text==='✅ View Media'));
  await toggle('add');await toggle('add');
  assert.ok(f.calls.at(-1).reply_markup.inline_keyboard.flat().some(b=>b.text==='⬜ Add Media'));
  await toggle('link');await f.msg(1,'https://example.test/route',{message_id:100});
  // The actual text is still the message copied; the URL is not posted as a separate message.
  await f.msg(1,undefined,{message_id:101,video:{file_id:'fictional-video'}});
  await f.cb(1,'bm-send:'+f.e.id+':'+token);
  const copies=f.calls.filter(c=>c.method==='copyMessage');
  assert.deepEqual(copies.map(c=>[c.chat_id,c.message_id]),[[2,99],[2,101],[1,99],[1,101]]);
  for(const copy of copies.filter(c=>c.message_id===99)){
    assert.deepEqual(copy.reply_markup.inline_keyboard.map(([b])=>b.text),['Open link','View Media']);
    assert.equal(copy.reply_markup.inline_keyboard[0][0].url,'https://example.test/route');
  }
  assert.ok(copies.filter(c=>c.message_id===101).every(c=>!c.reply_markup));
  assert.equal(broadcastHistory(f.data,1,f.e.id)[0].sample,'delivered');
});

test('media revocation removes only the optional buttons, not the custom text or organiser sample',async()=>{
  const f=fixture();f.e.permissions={viewMedia:true,uploadMedia:true};
  f.e.mediaRevokedUsers={2:true};
  await f.cb(1,'bm:'+f.e.id);const {token}=f.data.sessions[1];
  await f.cb(1,'bm-type:'+f.e.id+':view:'+token);
  await f.msg(1,'My update');await f.cb(1,'bm-send:'+f.e.id+':'+token);
  const [guest,organiser]=f.calls.filter(c=>c.method==='copyMessage');
  assert.equal(guest.chat_id,2);assert.equal(guest.reply_markup,undefined);
  assert.equal(organiser.chat_id,1);assert.equal(organiser.reply_markup.inline_keyboard[0][0].text,'View Media');
  assert.equal(broadcastHistory(f.data,1,f.e.id)[0].delivered,1);
});
