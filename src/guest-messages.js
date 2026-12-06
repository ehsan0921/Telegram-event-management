import { randomBytes } from 'node:crypto';
import { invitationAvailable } from './invitations.js';
import { hasRecordedResponse } from './invitation-management.js';
import { invitationHistory } from './invitation-history.js';
import { InputError } from './time.js';
import { mediaCan, permissions } from './permissions.js';
import { upcoming } from './reminders.js';

const types = { custom:'Custom message', reminder:'Pre-event reminder', link:'Send a link', view:'View Media', add:'Add Media' };
const photoPermissions = { view:'viewMedia', add:'uploadMedia' };

export function broadcastOptions(event, now=Date.now()) {
  return { custom:true, reminder:event.kind!=='photos' && upcoming(event,now), link:true,
    view:event.kind!=='photos' && !event.cancelled && permissions(event).viewMedia,
    add:event.kind!=='photos' && !event.cancelled && permissions(event).uploadMedia };
}

function cleanBroadcastLink(raw) {
  if(typeof raw!=='string' || raw.length>2048 || /[\s\u0000-\u001f\u007f\\]/.test(raw.trim()))throw new InputError('Enter a valid HTTPS link.');
  let url;
  try { url=new URL(raw.trim()); } catch { throw new InputError('Enter a valid HTTPS link.'); }
  if(url.protocol!=='https:' || !url.hostname || url.username || url.password)throw new InputError('Enter a valid HTTPS link.');
  // Invitation and album capability links are not suitable for a broadcast.
  if(['t.me','telegram.me','www.t.me','www.telegram.me'].includes(url.hostname.toLowerCase()) &&
      ['start','startapp'].some(key=>url.searchParams.getAll(key).some(v=>/^([ipu]|c)_/i.test(v))))throw new InputError('Use the media buttons or a link that does not grant private access.');
  return url.href;
}

const actionTypes=['link','view','add'];
const toggleLabel={link:'Open link',view:'View Media',add:'Add Media',reminder:'Pre-event reminder'};

function actionRow(bot,event,kind,link) {
  if(kind==='link')return [{text:toggleLabel.link,url:cleanBroadcastLink(link)}];
  if(!/^[A-Za-z0-9_]{5,32}$/.test(bot.username||''))throw new InputError('The media link is not available right now.');
  return [{text:toggleLabel[kind],url:'https://t.me/'+bot.username+(kind==='view'?'?startapp=gallery_':'?start=a_')+event.id}];
}

// Removing a button does not suppress the organiser's message. Recheck access at send time.
export function broadcastRecipientMarkup(data,owner,token,chatId,value) {
  const record=broadcastRecord(data,owner,token);
  if(!value?.inline_keyboard || !record?.composed || chatId===owner)return value;
  const event=data.events[record.event];
  const rows=value.inline_keyboard.map(row=>row.filter(b=>{
    const kind=b.text===toggleLabel.view?'view':b.text===toggleLabel.add?'add':null;
    return !kind || (broadcastOptions(event)[kind] && mediaCan(event,chatId,photoPermissions[kind],data.preferences[chatId]));
  })).filter(row=>row.length);
  return rows.length?markup(rows):undefined;
}

export function prepareBroadcast(bot,id,event,draft,now=Date.now()) {
  if(draft.buttons!==undefined){
    const actionList=draft.buttons,options=broadcastOptions(event,now);
    if(!Array.isArray(actionList) || actionList.length>3 || actionList.some(kind=>!actionTypes.includes(kind)))throw new InputError('Choose valid message buttons.');
    if(draft.type!==undefined && !['custom','reminder'].includes(draft.type))throw new InputError('Choose a message type.');
    const type=draft.type==='reminder'?'reminder':'custom';
    if(type==='reminder' && !options.reminder)throw new InputError('Reminders can only be sent before the event starts.');
    const kinds=actionTypes.filter(kind=>actionList.includes(kind));
    if(kinds.some(kind=>!options[kind]))throw new InputError('A selected media option is no longer enabled for guests.');
    const recipients=broadcastRecipients(event,draft.groups);
    if(!recipients.length)throw new InputError('No reachable guests selected for this message.');
    const items=[...draft.items], body=draft.text||'';
    const extra=kinds.map(kind=>actionRow(bot,event,kind,draft.link));
    if(type==='reminder')extra.unshift([button('Open event','v:'+event.id)]);
    if(!body && !items.length && !extra.length)throw new InputError('Write your message or attach files first. Then press Send message.');
    const standalone=!body && !items.length;
    return {type,recipients,text:body || (standalone && type==='custom'?'The organiser shared an update.':''),items,extra,composed:true,standalone,
      actionItem:draft.lastTextItem ?? items.at(-1)};
  }
  const raw=draft.type===undefined?'custom':draft.type;
  if(typeof raw!=='string' || !Object.hasOwn(types,raw))throw new InputError('Choose a message type.');
  const type=raw;
  if(!broadcastOptions(event,now)[type])throw new InputError(type==='reminder'?'Reminders can only be sent before the event starts.':'This media option is not enabled for guests.');
  const recipients=broadcastRecipients(event,draft.groups).filter(chatId=>!photoPermissions[type] || mediaCan(event,chatId,photoPermissions[type],bot.db.preferences[chatId]));
  if(!recipients.length)throw new InputError('No reachable guests selected for this message.');
  const text=type==='custom'?(draft.text||''):type==='reminder'?'Reminder: '+event.title:type==='link'?'The organiser shared a link.':type==='view'?'Event media is ready to view.':'You can add media to this event.';
  const items=type==='custom'?[...draft.items]:[];
  if(type==='custom' && !items.length && !text)throw new InputError('Write your message or attach files first. Then press Send message.');
  if((type==='view'||type==='add') && !/^[A-Za-z0-9_]{5,32}$/.test(bot.username||''))throw new InputError('The media link is not available right now.');
  const extra=type==='link'?[[{text:'Open link',url:cleanBroadcastLink(draft.link)}]]:
    type==='view'?[[{text:'View Media',url:'https://t.me/'+bot.username+'?startapp=gallery_'+event.id}]]:
    type==='add'?[[{text:'Add Media',url:'https://t.me/'+bot.username+'?start=a_'+event.id}]]:
    type==='reminder'?[[button('Open event','v:'+event.id)]]:null;
  return {type,recipients,text,items,extra};
}

// Apply the same deadline and permissions again when the durable queue actually sends.
export function broadcastDeliveryAllowed(data,owner,token,chatId,now=Date.now()) {
  const record=broadcastRecord(data,owner,token);
  const event=record && data.events[record.event];
  if(!record || record.undone || record.failures?.[chatId] || !event || event.cancelled || event.owner!==owner)return false;
  if(record.type==='reminder' && (!upcoming(event,now) || event.startsAt!==record.reminderFor)){
    (record.failures ||= {})[chatId]='expired';
    return false;
  }
  if(chatId===owner && record.ownerCopy===true)return true;
  if(!event.guests[chatId] || !invitationAvailable(event,chatId) ||
      (photoPermissions[record.type] && !mediaCan(event,chatId,photoPermissions[record.type],data.preferences[chatId]))){
    (record.failures ||= {})[chatId]='unavailable';
    return false;
  }
  return true;
}

const groups = { yes: 'Accepted', no: 'Rejected', maybe: 'Maybe', later: 'Respond later', unanswered: 'Unanswered' };
const markup = rows => ({ inline_keyboard: rows });
const button = (text, callback_data) => ({ text, callback_data });
export const broadcastKeyboard = () => ({keyboard:[[{text:'📨 Send message'},{text:'✖ Cancel'}]],resize_keyboard:true,is_persistent:true});
export function broadcastRecord(data, owner, token) { return data.preferences[owner]?.broadcasts?.[token]; }
export function broadcastHistory(data,owner,eventId) {
  return Object.entries(data.preferences[owner]?.broadcasts || {}).filter(([,r])=>r.event===eventId).map(([token,r])=>{
    const recipients=new Map();
    for(const receipt of r.receipts)recipients.set(String(receipt.chatId),(recipients.get(String(receipt.chatId)) || 0)+1);
    const own=String(owner), sampleCount=r.ownerCopy ? (recipients.get(own)||0) : 0;
    const sample=r.ownerCopy ? (sampleCount>=r.expectedMessages?'delivered':r.failures?.[own]?'failed':r.undone?'stopped':'pending') : null;
    if(r.ownerCopy)recipients.delete(own);
    const delivered=r.expectedMessages ? [...recipients.values()].filter(n=>n>=r.expectedMessages).length : null;
    const failed=Object.keys(r.failures || {}).filter(id=>(!r.ownerCopy||id!==own) && (!r.expectedMessages || (recipients.get(id) || 0)<r.expectedMessages)).length;
    const createdAt=r.createdAt || r.undoUntil-300000;
    const deleted=r.receipts.filter(receipt=>receipt.deleted).length;
    const deleteFailed=r.receipts.filter(receipt=>receipt.deleteFailed).length;
    return {token,createdAt,preview:r.preview || 'Previous message (content unavailable)',attachments:r.attachments || [],count:r.count,delivered,failed,sample,pending:delivered===null?null:Math.max(0,r.count-delivered-failed),undone:!!r.undone,deleted,deleteFailed,deletePending:r.undone?Math.max(0,r.receipts.length-deleted-deleteFailed):0,canDelete:!r.undone && Date.now()-createdAt<48*3600000};
  }).sort((a,b)=>b.createdAt-a.createdAt).slice(0,100);
}
export async function queueBroadcastDelete(bot,owner,token,receipt) {
  if(receipt.deleted)return;
  const result=await bot.api('deleteMessage',{chat_id:receipt.chatId,message_id:receipt.messageId,__broadcastDelete:{owner,token}});
  if(result===true)receipt.deleted=true;
}
export function broadcastDeliveryResult(data,owner,token,chatId,result,messageId) {
  const r=broadcastRecord(data,owner,token);if(!r)return;
  if(messageId!==undefined){
    const receipt=r.receipts.find(item=>item.chatId===chatId && item.messageId===messageId);
    if(receipt){receipt.deleted=result.ok===true;receipt.deleteFailed=!result.ok;}
  }else if(!result.ok){(r.failures ||= {})[chatId]=result.snapshotBlocked?'test-restricted':result.error_code===403?'unavailable':'failed';}
}
export function broadcastRecipients(e, selected) {
  return Object.entries(e.guests).filter(([id,g]) => Number.isSafeInteger(Number(id)) && Number(id)>0 && Number(id)!==e.owner && invitationAvailable(e,Number(id)) && selected.includes(hasRecordedResponse(g,invitationHistory(e,g.invitationToken),Number(id)) ? g.status : 'unanswered')).map(([id])=>Number(id));
}
export async function broadcastReceipt(bot, owner, token, chatId, messageId) {
  const record=broadcastRecord(bot.db,owner,token);
  if(!record || !Number.isSafeInteger(messageId) || messageId<=0)return;
  const key=chatId+':'+messageId;
  if(record.receipts.some(r=>r.key===key))return;
  const receipt={key,chatId,messageId,sentAt:Date.now()};record.receipts.push(receipt);
  if(record.undone)await queueBroadcastDelete(bot,owner,token,receipt);
}
export async function undoBroadcast(bot,id,token,deleteOld=false) {
  const record=broadcastRecord(bot.db,id,token);
  if(!record)return bot.send(id,'This message is unavailable.');
  if(record.undone)return bot.send(id,'Undo already requested.');
  if(deleteOld ? Date.now()-(record.createdAt || record.undoUntil-300000)>=48*3600000 : Date.now()>record.undoUntil)return bot.send(id,deleteOld?'Telegram can only delete messages sent within 48 hours.':'The five-minute undo window has ended.');
  record.undone=true;
  record.deleteRequestedAt=Date.now();
  for(const r of record.receipts)await queueBroadcastDelete(bot,id,token,r);
  return bot.api('sendMessage',{chat_id:id,text:'Undo requested. Queued messages are stopped; delivered messages are being deleted.',__broadcastNotice:true});
}
export async function startBroadcast(bot,id,e,quiet=false) {
  bot.session(id,{step:'broadcast',event:e.id,token:randomBytes(6).toString('hex'),groups:['yes'],items:[],buttons:[],chatComposer:!quiet});
  if(!quiet){await broadcastMenu(bot,id,e);return bot.send(id,'Write your message or attach files. When finished, press Send message.',broadcastKeyboard());}
}
export function broadcastMenu(bot,id,e,message) {
  const s=bot.db.sessions[id],counts=Object.fromEntries(Object.keys(groups).map(key=>[key,broadcastRecipients(e,[key]).length]));
  const options=Object.entries(groups).map(([key,label])=>button(`${s.groups.includes(key)?'✅':'❌'} ${label} (${counts[key]})`,`bm-group:${e.id}:${key}:${s.token}`));
  const text=`${e.title}\nMessage guests · ${broadcastRecipients(e,s.groups).length} recipients\nChoose recipient categories below.\nWrite your message and switch on any buttons to include below it.`;
  const reply_markup=markup([
    [button(`${s.groups.length===Object.keys(groups).length?'✅':'❌'} All` ,`bm-group:${e.id}:all:${s.token}`)],
    ...Array.from({length:Math.ceil(options.length/2)},(_,i)=>options.slice(i*2,i*2+2)),
    ...Object.entries(broadcastOptions(e)).filter(([kind,enabled])=>kind!=='custom' && (enabled || s.type===kind || s.buttons?.includes(kind))).map(([type])=>[button((s.type===type || s.buttons?.includes(type)?'✅ ':'⬜ ')+toggleLabel[type],`bm-type:${e.id}:${type}:${s.token}`)]),
  ]);
  if(message?.chat?.id===id && Number.isSafeInteger(message.message_id) && message.message_id>0)return bot.api('editMessageText',{chat_id:id,message_id:message.message_id,text,reply_markup,__broadcastNotice:true});
  return bot.send(id,text,reply_markup);
}
export function toggleBroadcast(bot,id,e,key,message) {
  const s=bot.db.sessions[id];
  if(key==='all')s.groups=s.groups.length===Object.keys(groups).length?[]:Object.keys(groups);
  else if(Object.hasOwn(groups,key))s.groups=s.groups.includes(key)?s.groups.filter(k=>k!==key):[...s.groups,key];
  return broadcastMenu(bot,id,e,message);
}
export async function chooseBroadcastType(bot,id,e,type,message) {
  if(!Object.hasOwn(types,type))return bot.send(id,'That option is not available.');
  const s=bot.db.sessions[id];
  const selected=s.type===type || s.buttons?.includes(type);
  if(!selected && !broadcastOptions(e)[type])return bot.send(id,'That option is not available.');
  // Older in-flight drafts and callback buttons remain usable.
  if(!s.buttons){s.buttons=actionTypes.includes(s.type)?[s.type]:[];if(s.type!=='reminder')delete s.type;}
  if(type==='reminder')s.type=selected?'custom':'reminder';
  else if(type!=='custom'){
    s.buttons=selected?s.buttons.filter(kind=>kind!==type):[...s.buttons,type];
    if(type==='link'){s.awaitingLink=!selected;delete s.link;}
  }
  await broadcastMenu(bot,id,e,message);
  if(type==='link' && s.awaitingLink)return bot.send(id,'Send the HTTPS link as your next chat message, then continue writing your message.',broadcastKeyboard());
}

export function collectBroadcast(bot,id,e,m) {
  const s=bot.db.sessions[id];
  if(s.awaitingLink || (!s.buttons && s.type==='link')){
    try{s.link=cleanBroadcastLink(m.text);s.awaitingLink=false;return bot.send(id,'Link added. Keep writing your message or press Send message.',broadcastKeyboard());}
    catch(error){return bot.send(id,error.message,broadcastKeyboard());}
  }
  if(!s.buttons && s.type && s.type!=='custom')return bot.send(id,'Choose an optional button or press Send message.',broadcastKeyboard());
  if(!(m.text || m.photo || m.video || m.document || m.audio || m.voice || m.animation) || !Number.isSafeInteger(m.message_id))return bot.send(id,'Send text or attach media or a file.');
  if(s.items.includes(m.message_id))return;
  if(s.items.length>=20)return bot.send(id,'Maximum 20 items. Tap Send message below.');
  s.items.push(m.message_id);
  if(m.text)s.lastTextItem=m.message_id;
  (s.previews ||= []).push((m.text || m.caption || '').slice(0,500));
  if(!m.text)(s.attachments ||= []).push(m.document?.file_name || m.audio?.file_name || (m.photo?'Media':m.video?'Video':m.voice?'Voice message':'Attachment'));
  // Albums arrive as separate updates; avoid a reply for every attachment.
}
export async function sendBroadcast(bot,id,e,prepared) {
  const s=bot.db.sessions[id];
  let message=prepared;
  if(!message){
    try{message=prepareBroadcast(bot,id,e,s);}
    catch(error){if(!(error instanceof InputError))throw error;return bot.send(id,error.message,broadcastKeyboard());}
  }
  const {type,recipients,text,items,extra,composed,standalone,actionItem}=message;
  const pref=bot.db.preferences[id] ||= {},records=pref.broadcasts ||= {};
  const token=s.token, createdAt=Date.now();
  records[token]={event:e.id,type,...(composed?{composed:true}:{}),...(type==='reminder'?{reminderFor:e.startsAt}:{}),ownerCopy:true,
    count:recipients.length,createdAt,preview:(text || s.previews?.filter(Boolean).join('\n') || (type==='reminder'?'Reminder: '+e.title:'Message with attachments')).slice(0,4000),
    attachments:type==='custom' || composed?(s.attachments || []):[],expectedMessages:(!standalone && (type==='custom' || composed)?1+(text?1:0)+items.length:1),
    undoUntil:createdAt+300000,receipts:[],undone:false};
  bot.session(id);
  const send=async(chatId,method,params)=>{
    if(!broadcastDeliveryAllowed(bot.db,id,token,chatId))return;
    try{
      const allowedMarkup=broadcastRecipientMarkup(bot.db,id,token,chatId,params.reply_markup);
      const result=await bot.api(method,{chat_id:chatId,...params,...(params.reply_markup?{reply_markup:allowedMarkup}:{}),__broadcast:{owner:id,token}});
      await broadcastReceipt(bot,id,token,chatId,result?.message_id);
    }catch(error){
      if(chatId!==id)throw error;
      broadcastDeliveryResult(bot.db,id,token,chatId,{ok:false,error_code:error.code});
    }
  };
  for(const chatId of [...recipients,id]){
    if(standalone || (!composed && type!=='custom')){
      const body=type==='reminder'?(text || 'Reminder: '+e.title)+'\n'+bot.time(e,chatId):text;
      await send(chatId,'sendMessage',{text:body,reply_markup:markup(extra)});
      continue;
    }
    await send(chatId,'sendMessage',{text:type==='reminder'?'Reminder: '+e.title+'\n'+bot.time(e,chatId):`📨 Message from the organiser — ${e.title}`});
    if(text)await send(chatId,'sendMessage',{text,...(extra?.length?{reply_markup:markup(extra)}:{})});
    for(const messageId of items)await send(chatId,'copyMessage',{from_chat_id:id,message_id:messageId,...(!text && messageId===actionItem && extra?.length?{reply_markup:markup(extra)}:{})});
  }
  if(s.chatComposer)await bot.home(id,'Message queued. Back to the main menu.',true);
  return bot.api('sendMessage',{chat_id:id,text:`Sending to ${recipients.length} guests now, with a copy for you. Undo is available for 5 minutes.`,reply_markup:markup([[button('↩ Undo message',`bm-undo:${token}`)],[button('Back to event',`v:${e.id}`)]]),__broadcastNotice:true});
}
