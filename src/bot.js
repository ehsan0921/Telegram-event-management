import {visibleMedia} from './media-reference.js';
import {startProgress,parseProgressText,progressTextAction,rememberAlbumCancelLabel} from './media-progress-core.js';
import {albumMain,albumMenuCallback} from './album-menu.js';
import {albumReplyMarkup,currentAlbum,albumTextAction} from './album-reply.js';
import {paymentMethod,paidEvent} from './event-payment.js';
import {qrPhoto} from './telegram-upload.js';
import {albumMembers} from './album-members.js';
import {changeAlbumAccess} from './album-access.js';
import {leaveAlbum,removeInvitation} from './stuff.js';
import {uploadedMedia,mediaMethods,mediaPayload} from './media-preview.js';
import {mediaDeliveryState,queueMedia,queueMediaFiles,refreshMedia,cancelMedia,notifyMediaFollowers,resumeMediaForExplicitRequest} from './media-delivery.js';
import {startBroadcast,toggleBroadcast,chooseBroadcastType,collectBroadcast,sendBroadcast,undoBroadcast} from './guest-messages.js';
import {invitationMode,claimInvitation,invitationSettings,invitationParticipantMode,oneTimeInvites,invitationAvailable,consumeInvitation,reconcileInvitationClaims} from './invitations.js';
import {isManager,cohostEntries,cohostIds,cohostGuard,cohostLink,createCohostInvite,revokeCohost,claimCohost} from './cohosts.js';
import {invitationLinksCard,invitationCopyCard} from './invitation-links.js';
import {appendInvitationHistory} from './invitation-history.js';
import {startChatCreation,chatCreationMessage,chatCreationCallback} from './chat-creation.js';
import {manualInstructions,manualReport,manualConfirm} from './manual-payment.js';
import { priceText } from './pricing.js';
import { issueTicket } from './tickets.js';
import { randomBytes } from 'node:crypto';
import { invoice, checkout, successful, orderFor, requestRefund, refundResult } from './payments.js';
import { eventTime, InputError } from './time.js';
import { photoCollection,photoLinks,showsUploaders,mediaRevoked,mediaRole,mediaCan,uploadLink, shareUploadLink,asksPhone,asksComments,requiresApproval,asksParticipantCount,hidesLocation } from './permissions.js';
import { upcoming, eventGroup, setReminder, reminderOptions, reminderLabel, applyDefaultReminder } from './reminders.js';
import { permissions, permissionLabels, can, guests, confirmed, canSeeLocation, responsesClosed, responseCounts, participantCount } from './permissions.js';

const labels = { yes: '✅ Accepted', no: '❌ Not coming', maybe: '🤔 Tentative', later: '⏳ Respond later' };
const button = (text, callback_data) => ({ text, callback_data });
const keyboard = (...rows) => ({ inline_keyboard: rows });
const paired = buttons => Array.from({ length: Math.ceil(buttons.length / 2) }, (_, index) => buttons.slice(index * 2, index * 2 + 2));
const name = u => [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || 'Guest';
const clean = (s, max = 1000) => typeof s === 'string' ? s.trim().slice(0, max) : '';
const changeCountLabel = count => `${count} ${count===1?'person':'people'} · Change`;
const hasRecordedResponse = guest => typeof guest?.responseRecorded==='boolean' ? guest.responseRecorded : guest?.responseVersion>0 || ['yes','no','maybe'].includes(guest?.status);
const menu = { new: '🎉 Create event', events: '📅 My events', help: '❓ Help', home: '🏠 Main menu', cancel: '✖️ Cancel input', skip: '⏭ Skip', done: '✅ Finish uploads', name: '👤 Use Telegram name', app: 'App', picker: '🗓 Pick date & time', pending: '⏳ Pending invitations' };
const reply = (...rows) => ({ keyboard: rows.map(row => row.map(text => typeof text === 'string' ? { text } : text)), resize_keyboard: true, is_persistent: true });
// The authenticated App launcher lives in Telegram's built-in chat menu.
Object.assign(menu,{create:'➕ Create',stuff:'🗂 My stuff',settings:'⚙️ Settings',account:'👤 My account'});
const homeKeyboard = () => reply([menu.create, menu.stuff], [menu.app,menu.settings,menu.account]);

export class Bot {
  constructor(store, api, username, appUrl) { this.store = store; this.api = api; this.username = username; this.appUrl = appUrl; this.store.data.preferences ||= {}; }
  get db() { return this.store.data; }
  send(id, text, reply_markup, entities) { return this.api('sendMessage', { chat_id: id, text, ...(reply_markup ? { reply_markup } : {}), ...(entities ? { entities } : {}) }); }
  clearButtons(id,message){if(message?.chat?.id!==id || !Number.isSafeInteger(message.message_id) || message.message_id<=0)return Promise.resolve();return this.api('editMessageReplyMarkup',{chat_id:id,message_id:message.message_id,reply_markup:{inline_keyboard:[]}}).catch(()=>{});}
  async long(id, text, markup) {
    for (let i = 0; i < text.length; i += 3900) await this.send(id, text.slice(i, i + 3900), i + 3900 >= text.length ? markup : undefined);
  }
  idleKeyboard(id){const session=this.db.sessions[id];return session && session.step!=='media'?this.inputKeyboard(session):albumReplyMarkup(this,id) || homeKeyboard();}
  inputKeyboard(s) {
    if (this.appUrl && (s.step === 'when' || (s.step === 'edit' && s.field === 'when'))) return reply([menu.picker], [menu.cancel]);
    if (s.step === 'phone') return reply([{ text: '📱 Share my phone number', request_contact: true }], [menu.skip, menu.cancel]);
    if (s.step === 'name') return reply([menu.name], [menu.cancel]);
    if (s.step === 'upload') return reply([menu.done], [menu.cancel]);
    if (['description', 'inviteMessage', 'comment', 'banner', 'cohostLabel'].includes(s.step)) return reply([menu.skip], [menu.cancel]);
    return reply([menu.cancel]);
  }
  prompt(id, text) { return this.send(id, text, this.inputKeyboard(this.db.sessions[id])); }
  participantPicker(id,e,more=false) {
    const s=this.db.sessions[id];
    if(!s || s.event!==e.id)return this.card(id,e);
    s.countToken ||= randomBytes(4).toString('hex');
    s.baseVersion ??= e.guests[id]?.responseVersion || 0;
    const start=more?6:1;
    return this.send(id,'How many people? Include yourself. Max 10.',keyboard(
      Array.from({length:5},(_,i)=>button(String(start+i),`size:${e.id}:${start+i}:${s.countToken}`)),
      [button(more?'1–5':'More · 6–10',`size:${e.id}:${more?'first':'more'}:${s.countToken}`)],
      [button('Cancel',`v:${e.id}`)]));
  }
  participantConfirmation(id,e,s) {
    s.step='participantConfirm';s.countToken ||= randomBytes(4).toString('hex');
    s.baseVersion ??= e.guests[id]?.responseVersion || 0;
    const count=participantCount(e,s.response);
    return this.send(id,`Confirm ${count} ${count===1?'person':'people'} attending?`,keyboard(
      [button(`Yes, ${count}`,`count-confirm:${e.id}:yes:${s.countToken}`),button(changeCountLabel(count),`count-confirm:${e.id}:change:${s.countToken}`)],
      [button('Cancel',`v:${e.id}`)]));
  }
  countEditable(e,id) {
    const g=e?.guests[id];
    return !!(g && invitationParticipantMode(e,g)!=='fixed' && !isManager(e,id) && !e.cancelled && !responsesClosed(e) && !['reported','paid','processing','refund_pending','refund_failed'].includes(g.payment?.status) && !e.checkIns?.[g.ticket]);
  }
  async chooseParticipants(id,e,s,count) {
    if(!this.countEditable(e,id) || s.baseVersion!==(e.guests[id]?.responseVersion || 0)){this.session(id);return this.card(id,e);}
    if(!Number.isSafeInteger(count) || count<1 || count>10)return this.participantPicker(id,e);
    const explicit=invitationParticipantMode(e,s.response)!=='default';
    s.response.participants=explicit || asksParticipantCount(e) ? count : 1;
    if(s.countOnly){
      if(s.response.participants===participantCount(e,e.guests[id])){this.session(id);return this.card(id,e);}
      if(s.response.status==='yes')return this.saveResponse(id,e,s.response);
      const previous=e.guests[id];
      e.guests[id]={...previous,participants:s.response.participants,responseVersion:(previous.responseVersion || 0)+1};
      appendInvitationHistory(e,previous.invitationToken,hasRecordedResponse(previous)?'changed':'edited',{actorRole:'guest',actorId:id,userId:id,name:previous.name,...(hasRecordedResponse(previous)?{status:previous.status,previousStatus:previous.status}:{}),participants:s.response.participants,previousParticipants:participantCount(e,previous)});
      this.session(id);return this.card(id,e);
    }
    return this.afterIdentity(id,e,s);
  }
  hasPending(id) { return Object.values(this.db.events).some(e => !this.db.preferences[id]?.hiddenEvents?.[e.id] && this.allowed(e,id) && !isManager(e,id) && invitationMode(e)!=='tickets' && !e.cancelled && e.guests[id]?.status === 'later'); }
  home(id, text = 'Welcome to XEvents 🎉\nTap Create to make an event or media album, or My stuff to find yours.',immediate=false) { if(this.db.preferences[id])delete this.db.preferences[id].activeAlbum;return this.api('sendMessage',{chat_id:id,text,reply_markup:homeKeyboard(),...(immediate?{__broadcastNotice:true}:{})}); }
  session(id, value) { if(!['media','upload'].includes(value?.step) && this.db.preferences[id])delete this.db.preferences[id].activeAlbum;if (value) { if(value.step==='upload')value.uploadBatch ||= randomBytes(8).toString('hex');this.db.sessions[id] = value; } else delete this.db.sessions[id]; }
  uploadStatus(id, eid, message=this.uploadReceipt, saved) {
    const session=this.db.sessions[id];
    eid ||= session?.step==='upload' ? session.event : this.db.preferences[id]?.lastUploadEvent;
    const e=this.db.events[eid];
    if(!e || e.cancelled || !this.mediaAllowed(e,id))return this.home(id,'This upload is no longer available.');
    const uploading=session?.step==='upload' && session.event===eid;
    const count=e.media.filter(item=>item.by===id).length;
    const rows=[[button('↻ Refresh',`upload-status:${eid}`)]];
    if(this.mediaCan(e,id,'uploadMedia'))rows.push([button('📎 Add media',`media-add:${eid}`)]);
    if(this.mediaCan(e,id,'viewMedia') && this.appUrl)rows.push([this.miniButton('🗂 Shared media',`?gallery=${eid}`)]);
    rows.push([button('Back',`v:${eid}`),button(menu.home,'nav:home')]);
    const edit=message?.chat?.id===id && Number.isSafeInteger(message.message_id) && message.message_id>0;
    return this.api(edit?'editMessageText':'sendMessage',{chat_id:id,...(edit?{message_id:message.message_id}:{}),text:`${e.title}\n${uploading?'⏳ Uploads are still being received. Please wait, then tap Finish uploads.':`✅ Uploads finished.${saved===undefined?'':` ${saved} saved in this upload.`}`}\n${count} of your files saved.\n${uploading?'Wait for Telegram to finish sending your files. Refresh to check the latest saved count.':'Only files received and saved are counted. If a file is missing, tap Add media to send it again.'}`,reply_markup:keyboard(...rows),__uploadNotice:true});
  }
  link(e) { return `https://t.me/${this.username}?start=e_${e.id}`; }
  miniButton(text, params = '') { return { text, web_app: { url: this.appUrl + params } }; }
  time(e, id) { return eventTime(e, this.db.preferences[id]?.timezone); }
  updatedAt(e, id, now = new Date()) {
    const options = { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' };
    const zone = this.db.preferences[id]?.timezone || e.timezone || 'UTC';
    let formatted;
    try { formatted = new Intl.DateTimeFormat('en-AU', { ...options, timeZone: zone }).format(now); }
    catch { formatted = new Intl.DateTimeFormat('en-AU', { ...options, timeZone: 'UTC' }).format(now); }
    return 'Last updated: ' + formatted;
  }
  allowed(e, id) { return e && (isManager(e,id) || !!e.guests[id] && invitationAvailable(e,id)); }
  mediaAllowed(e, id) { return e && !mediaRevoked(e,id) && (e.kind==='photos' ? !!mediaRole(e,id,this.db.preferences[id]) : this.allowed(e, id) || !!mediaRole(e,id,this.db.preferences[id])); }
  mediaCan(e,id,key) { return mediaCan(e,id,key,this.db.preferences[id]); }
  async mediaCard(id,e){
    if(!e || e.cancelled || !this.mediaAllowed(e,id) || !this.mediaCan(e,id,'viewMedia'))return this.home(id,'This media link is unavailable.');
    this.db.preferences[id] ||= {};const pref=this.db.preferences[id];
    // Clear only a previously issued album keyboard, never a live Cancel control.
    if(pref.activeAlbum && !pref.albumControlsInline && !albumReplyMarkup(this,id))await this.send(id,'Album controls are below.',{remove_keyboard:true});
    pref.activeAlbum=e.id;pref.albumControlsInline=true;rememberAlbumCancelLabel(this,id);
    return albumMain(this,id,e);
  }
  albumApp(id,e){
    if(!e || e.cancelled || !this.mediaAllowed(e,id) || !this.mediaCan(e,id,'viewMedia'))return this.send(id,'This album is unavailable. Open a current album link first.');
    if(!this.appUrl)return this.send(id,'The album app is not configured. No files were sent.');
    return this.send(id,`${e.title}\nOpen the album using this secure Telegram button.`,keyboard([this.miniButton('📂 Open album app',`?gallery=${e.id}`)]));
  }
  permissionKeyboard(e, prefix) {
    const settings = permissions(e);
    return paired([
      ...Object.entries({ guestList: 'Guest list', uploadMedia: 'Upload media', viewMedia: 'View media' }).map(([key, label]) => button(`${settings[key] ? '✅' : '⬜'} ${label}`, `${prefix}:${key}`)),
      ...(invitationMode(e)==='named' ? [] : [button(`${asksParticipantCount(e) ? '✅' : '⬜'} Group size`, `${prefix}:askParticipantCount`)]),
      button(`${asksPhone(e) ? '✅' : '⬜'} Ask phone`,`${prefix}:askPhone`),button(`${asksComments(e) ? '✅' : '⬜'} Ask comments`,`${prefix}:askComments`),
      button(`${e.qrEnabled!==false ? '✅' : '⬜'} QR codes`,`${prefix}:qrEnabled`),
      button(`${oneTimeInvites(e) ? '✅' : '⬜'} One-time links`,`${prefix}:oneTimeInvite`),
      ...(invitationMode(e)==='named' ? [] : [button(`${requiresApproval(e) ? '✅' : '⬜'} Approval`, `${prefix}:requireApproval`)]),
      button(`${hidesLocation(e) || requiresApproval(e) ? '✅' : '⬜'} Private location`, `${prefix}:hideLocation`),
      button(`${e.isPublic ? '🌍 Public' : '🔒 Private'}`, `${prefix}:isPublic`),
      button(`${e.allowLinkUploads ? '✅' : '⬜'} Link uploads`, `${prefix}:allowLinkUploads`)
    ]);
  }
  async creationPermissions(id, s) {
    const buttons = [
      button('Ticket link',`pc:${s.token}:mode-tickets`),button('Named invitations',`pc:${s.token}:mode-named`),
      ...this.permissionKeyboard(s.draft, `pc:${s.token}`).flat(),
      ...(this.appUrl ? [this.miniButton('🗓 Reply deadline', `?mode=deadline&session=${s.token}`)] : []),
      button('🔔 ' + reminderLabel(s.draft.defaultReminder || 0), `pc:${s.token}:defaultReminder`),
      button(s.draft.banner ? '🖼 Replace banner' : '🖼 Add banner', `pb:${s.token}`),
      button('🎉 Create event', `pd:${s.token}`), button('Cancel', 'nav:home')
    ];
    return this.send(id, `Guest options\nTap to enable extras.${invitationMode(s.draft)==='named' ? '\nCounts come from your guest list; no approval is needed.' : ''}\nReminder: ${reminderLabel(s.draft.defaultReminder || 0)}\nReply deadline: ${s.draft.responseDeadline || 'None'}`, keyboard(...paired(buttons)));
  }
  async pendingInvitations(id) {
    const events = Object.values(this.db.events).filter(e => !this.db.preferences[id]?.hiddenEvents?.[e.id] && this.allowed(e,id) && !isManager(e,id) && invitationMode(e)!=='tickets' && !e.cancelled && e.guests[id]?.status === 'later');
    await this.home(id, events.length ? '⏳ Invitations you haven’t responded to yet. Tap an event to respond.' : 'You have no unanswered invitations.');
    for (const e of events) await this.send(id, `${e.title}\n${this.time(e, id)}${responsesClosed(e) ? '\nResponses closed — deadline passed' : ''}`, keyboard([button('Open invitation', `v:${e.id}`)]));
  }
  async ticket(id, e, requested = false) {
    const g = e.guests[id];
    if (!g || !confirmed(e, g) || e.owner === id || e.cancelled) return this.send(id, 'Your invitation details will be available after your response is approved.');
    g.ticket ||= randomBytes(6).toString('hex').toUpperCase();
    let codeText='';
    if(!this.appUrl && requested){
      try{codeText=`\nCheck-in code: ${issueTicket(e,id).code}\nValid this minute. Request your ticket again to refresh.`;}
      catch(error){if(!(error instanceof InputError))throw error;return this.send(id,error.message,keyboard([button('Back to event',`v:${e.id}`)]));}
    }
    const codeButton=this.appUrl ? this.miniButton('🎟 Check-in code',`?ticket=${e.id}`) : button('🎟 Check-in code',`ticket:${e.id}`);
    return this.long(id, `🎟 ${invitationMode(e)==='tickets' ? 'YOUR TICKET' : 'YOUR INVITATION'}\n\n${e.title}\nGuest: ${g.name}\nPeople: ${participantCount(e, g)}${codeText}\n\n🗓 ${this.time(e, id)}\n${priceText(e,this.db.preferences[id],this.pricing || this.db.preferences._pricing)}\n📍 ${e.location || 'Location to follow'}${e.ticketInfo ? '\n\n' + e.ticketInfo : ''}\n\n✅ Your place is confirmed.`, keyboard([codeButton],[button('Back to event', `v:${e.id}`)]));
  }
  paymentInfo(id,e){return paymentMethod(e)==='stars'?invoice(this,id,e):manualInstructions(this,id,e);}
  async beginAcceptance(id,e,from){
    if(isManager(e,id) || responsesClosed(e))return this.card(id,e);
    if(['paid','processing','refund_pending','refund_failed'].includes(e.guests[id]?.payment?.status))return this.card(id,e);
    const response={...(e.guests[id] || {name:name(from),phone:''}),answers:[],status:'yes'};
    const personal=invitationMode(e)==='named';
    const countMode=invitationParticipantMode(e,response);
    const step=personal ? countMode==='ask' || (countMode==='default' && asksParticipantCount(e)) ? 'participants' : countMode==='confirm' ? 'participantConfirm' : 'phone' : 'name';
    if(personal)response.participants=participantCount(e,response);
    this.session(id,{event:e.id,step,response});
    if(step==='participantConfirm')return this.participantConfirmation(id,e,this.db.sessions[id]);
    if(personal && step!=='participants')return this.afterIdentity(id,e,this.db.sessions[id]);
    if(step==='participants')return this.participantPicker(id,e);
    return this.prompt(id,personal ? 'Share your phone number, or tap Skip.' : 'Name for your ticket? Type it or use your Telegram name.');
  }
  namedInvitationContent(e,g,id,sharing=false) {
    const visible=sharing ? !(hidesLocation(e) || requiresApproval(e) || paidEvent(e)) : canSeeLocation(e,id);
    const location=visible ? e.location || 'The organiser will share the location.' : paidEvent(e) ? requiresApproval(e) ? 'Location will be available after approval and payment.' : 'Location will be available after confirmed payment.' : requiresApproval(e) ? 'Location will be available after your response is approved.' : 'Location will be available after you accept.';
    const count=participantCount(e,g),mode=invitationParticipantMode(e,g);
    const deadline=e.responseDeadline ? '\n⏰ Respond by: '+eventTime({startsAt:e.responseDeadline,timezone:e.deadlineTimezone || e.timezone || 'UTC'},this.db.preferences[id]?.timezone)+(responsesClosed(e) ? '\nResponses closed — deadline passed.' : '') : '';
    const intro=`Dear ${g.name},\n\nYou are invited to ${e.title} on ${this.time(e,id)}.\n📍 ${location}\n\n`;
    const asks=mode==='ask' || mode==='default' && asksParticipantCount(e),places=`${count} ${count===1?'place':'places'}`;
    const text=`${intro}${asks ? 'Choose how many people will attend when you accept (1–10).' : `The host has reserved ${places} for you.${mode==='fixed'?' This count is fixed.':''}`}\nPlease respond below.${deadline}\n${priceText(e,this.db.preferences[id],this.pricing || this.db.preferences._pricing)}\n\n`;
    return {text,entities:asks ? [] : [{type:'bold',offset:intro.length+'The host has reserved '.length,length:places.length}]};
  }
  namedInvitationText(e,g,id,sharing=false) { return this.namedInvitationContent(e,g,id,sharing).text; }
  personalLinks(id,e,page=0){return invitationLinksCard(this,id,e,page);}
  cohostCard(id,e,page=0){
    if(e.owner!==id)return this.send(id,'Only the owner can manage co-host access.');
    const entries=cohostEntries(e),pages=Math.max(1,Math.ceil(entries.length/10)),requested=Number(page);
    const current=Number.isSafeInteger(requested) && requested>=0 ? Math.min(requested,pages-1):0;
    const visible=entries.slice(current*10,(current+1)*10),rows=paired(visible.map(entry=>button(Array.from(`${entry.status==='active'?'✅':entry.status==='revoked'?'🚫':'🔗'} ${entry.label || entry.cohost?.name || 'Co-host link'}`).slice(0,64).join(''),`co-entry:${e.id}:${entry.id}`)));
    const lines=visible.map(entry=>`${entry.label || 'Co-host link'} · ${entry.status}${entry.cohost ? `\n${entry.cohost.name} · ${entry.cohost.username?'@'+entry.cohost.username:'No Telegram username'} · ID ${entry.cohost.id}`:''}`);
    if(!e.cancelled && !(e.endsAt && Date.parse(e.endsAt)<=Date.now()))rows.push([button('Create co-host link',`co-create:${e.id}`)]);
    const nav=[];
    if(current>0)nav.push(button('← Previous',`cohost:${e.id}:${current-1}`));
    if(current+1<pages)nav.push(button('Next →',`cohost:${e.id}:${current+1}`));
    if(nav.length)rows.push(nav);
    rows.push([button('Back to organiser tools',`h:${e.id}`)]);
    return this.long(id,`Co-hosts · ${e.title}\n${lines.length?lines.join('\n\n'):'No co-host links yet.'}\n\nTap an entry to share or revoke it.${pages>1?'\nPage '+(current+1)+' of '+pages:''}`,keyboard(...rows));
  }
  cohostEntryCard(id,e,entryId){
    if(e.owner!==id)return this.send(id,'Only the owner can manage co-host access.');
    const entry=cohostEntries(e).find(item=>item.id===entryId);
    if(!entry)return this.cohostCard(id,e);
    const url=cohostLink(e,this.username,entry.id),rows=[];
    if(url)rows.push([{text:'Copy link',copy_text:{text:url}},{text:'Share link',url:`https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(`Join me as co-host of ${e.title}. This link works once.`)}`}]);
    if(entry.status!=='revoked')rows.push([button(entry.status==='active'?'Revoke access':'Cancel unused link',`co-remove:${e.id}:${entry.id}`)]);
    rows.push([button('Back to co-hosts',`cohost:${e.id}`)]);
    const identity=entry.cohost ? `\n${entry.cohost.name}\n${entry.cohost.username?'@'+entry.cohost.username:'No Telegram username'} · ID ${entry.cohost.id}`:'';
    return this.send(id,`${entry.label || 'Co-host link'} · ${entry.status}${identity}${url?'\n\n'+url+'\nFirst person to open this link becomes co-host.':''}`,keyboard(...rows));
  }
  async notifyManagers(e,text,markup){
    for(const uid of new Set([e.owner,...cohostIds(e)].filter(Number.isSafeInteger)))await this.send(uid,text,markup).catch(()=>{});
  }
  async saveResponse(id, e, response) {
    if(!this.allowed(e,id) || !invitationAvailable(e,id,response.invitationToken)){this.session(id);return this.home(id,'This invitation has already been used by another guest. Ask the organiser for your own link.');}
    if(e.guests[id]?.payment?.status==='reported')return this.send(id,'The organiser is reviewing your payment. Ask them to resolve or clear the report before changing your response.');
    if (['paid','processing','refund_pending','refund_failed'].includes(e.guests[id]?.payment?.status)) return this.send(id,'Your paid or processing booking cannot be changed. Contact /paysupport to request a refund first.');
    if (responsesClosed(e)) { this.session(id); await this.home(id, 'The response deadline has passed. Your unfinished response was not saved.'); return this.card(id, e); }
    const previous=e.guests[id],hadResponse=hasRecordedResponse(previous);
    if(e.checkIns?.[previous?.ticket]){this.session(id);return this.send(id,'You are already checked in. Contact the organiser to change your invitation.',keyboard([button('Back to event',`v:${e.id}`)]));}
    if(previous?.status===response.status && response.status==='yes' && previous.approval==='approved' && JSON.stringify(previous.answers || [])===JSON.stringify(response.answers || []) && previous.name===response.name && previous.phone===response.phone && previous.comment===response.comment && participantCount(e,previous)===participantCount(e,response)){this.session(id);return this.card(id,e);}
    consumeInvitation(e,id,response,this.db.sessions);
    response.responseVersion=(previous?.responseVersion || 0)+1;
    response.responseRecorded=true;
    if (response.status === 'yes') {
      response.participants = participantCount(e, response);
      response.approval = requiresApproval(e) ? 'pending' : 'approved';
      if (requiresApproval(e) || paidEvent(e)) delete response.ticket; else response.ticket = randomBytes(6).toString('hex').toUpperCase();
    } else { delete response.approval; delete response.ticket; }
    e.guests[id] = response; this.session(id);
    appendInvitationHistory(e,response.invitationToken,hadResponse?'changed':'responded',{actorRole:'guest',actorId:id,userId:id,name:response.name,status:response.status,...(hadResponse?{previousStatus:previous.status,previousParticipants:participantCount(e,previous)}:{}),participants:participantCount(e,response)});
    if (response.status === 'yes') applyDefaultReminder(e, id);
    await this.home(id, invitationMode(e)==='tickets' ? requiresApproval(e) ? 'Your ticket request is saved. The organiser will send your ticket after approval and any required payment.' : paidEvent(e) ? 'Booking saved. Complete payment to receive your ticket.' : 'Your ticket is booked.' : response.status === 'yes' && requiresApproval(e) ? '✅ Your acceptance request is saved. The organiser will send your invitation details and ticket after approving your response.' : paidEvent(e) && response.status === 'yes' ? 'Acceptance saved. Complete payment to confirm your ticket.' : '✅ Response saved.');
    await this.notifyManagers(e, `${e.title}\n${response.name}: ${response.approval === 'pending' ? '⏳ Awaiting approval' : labels[response.status]}${response.status === 'yes' ? '\nPeople: ' + participantCount(e, response) : ''}${response.comment ? '\nComment: ' + response.comment : ''}`, response.approval === 'pending' ? keyboard([button('✅ Approve', `approve:${e.id}:${id}:${response.responseVersion || 0}`), button('❌ Reject', `reject:${e.id}:${id}:${response.responseVersion || 0}`)]) : undefined);
    if (confirmed(e, response) && (requiresApproval(e) || invitationMode(e)==='tickets')) await this.ticket(id, e);
    if (paidEvent(e) && response.status === 'yes' && response.approval === 'approved') await this.paymentInfo(id,e);
    return this.card(id, e);
  }
  async finishCreation(id, s) {
    if(invitationMode(s.draft)==='named'){
      if(s.draft.requireApproval===true)s.draft.hideLocation=true;
      s.draft.requireApproval=false;s.draft.askParticipantCount=false;
    }
    if(invitationMode(s.draft)==='named' && !Object.keys(s.draft.invitees || {}).length){s.step='guestNames';return this.prompt(id,'Guest names, one per line. Alex = ? asks; Alex = 2! confirms; Alex = 2 allows changes; Alex = 2* fixes two places. Max 10.');}
    const e = { ...s.draft, permissions: permissions(s.draft), id: randomBytes(8).toString('hex'), owner: id, guests: {}, media: [], cancelled: false, createdAt: new Date().toISOString() };
    this.db.events[e.id] = e; this.session(id); await this.home(id, invitationMode(e)==='named'?'🎉 Event ready! Open Personal invitations to share guest links.':'🎉 Event ready! Tap Share ticket link to invite people.'); return this.card(id, e);
  }
  async card(id, e, withBanner = true) {
    if(e.kind==='photos')return this.mediaCard(id,e);
    const owner=e.owner===id,host = isManager(e,id);
    const counted = responseCounts(e);
    let counts = can(e, id, 'guestList') ? [`People coming: ${counted.participants}`, ...(counted.pending ? [`People awaiting approval: ${counted.pendingParticipants}`] : []), ...Object.keys(labels).map(s => `${labels[s]}: ${counted[s]}`), ...(counted.pending ? [`⏳ Awaiting approval: ${counted.pending}`] : []), ...(counted.awaitingPayment ? [`⭐ Awaiting payment: ${counted.awaitingPayment}`] : [])].join('\n') : `Your response: ${e.guests[id]?.status === 'yes' && !confirmed(e, e.guests[id]) ? paidEvent(e) && (!requiresApproval(e) || e.guests[id]?.approval === 'approved') ? 'Awaiting payment' : 'Awaiting organiser approval' : labels[e.guests[id]?.status] || 'Not submitted'}`;
    const mode=invitationMode(e);
    if(mode==='tickets')counts=can(e,id,'guestList') ? `Confirmed tickets: ${counted.yes} · People: ${counted.participants} · Approval requests: ${counted.pending} · Awaiting payment: ${counted.awaitingPayment}` : e.guests[id]?.status==='yes' ? confirmed(e,e.guests[id]) ? 'Your ticket is confirmed.' : 'Your ticket request is saved.' : 'Book a ticket using the button below.';
    const closed = responsesClosed(e);
    const accepted = !host && e.guests[id]?.status === 'yes';
    const rsvpOnly=!host && !accepted && mode!=='tickets';
    const rows = e.cancelled || host || closed ? [] : mode==='tickets' ? accepted ? [] : [[button(requiresApproval(e) ? 'Request ticket' : 'Get ticket',`book:${e.id}`)]] : accepted ? [[button('Change response', `change:${e.id}`)]] : [
      [button('✅ Accept', `r:${e.id}:yes:${e.guests[id]?.responseVersion || 0}`), button('❌ Reject', `r:${e.id}:no:${e.guests[id]?.responseVersion || 0}`)],
      [button('🤔 Maybe', `r:${e.id}:maybe:${e.guests[id]?.responseVersion || 0}`), button('⏳ Respond later', `r:${e.id}:later:${e.guests[id]?.responseVersion || 0}`)]
    ];
    if(mode==='named' && this.countEditable(e,id) && (invitationParticipantMode(e,e.guests[id])==='preset' || accepted && invitationParticipantMode(e,e.guests[id])!=='default'))rows.push([button(changeCountLabel(participantCount(e,e.guests[id])),`group:${e.id}:edit:${e.guests[id]?.responseVersion || 0}`)]);
    const extras = [];
    if (!e.cancelled && (host || accepted)) {
      if (host) extras.push(...(mode==='named' ? [this.appUrl ? this.miniButton('Personal invitations',`?invitations=${e.id}`) : button('Personal invitations',`invite-links:${e.id}`)] : [{ text: mode==='tickets' ? 'Share ticket link' : '📨 Invite people', url: `https://t.me/share/url?url=${encodeURIComponent(this.link(e))}&text=${encodeURIComponent([e.inviteMessage,e.title].filter(Boolean).join('\n\n'))}` }]), button('⚙️ Manage', `h:${e.id}`));
      if(paidEvent(e) && (owner || !host))extras.push({text:owner?'Payments & refunds':'Payment support',url:`https://t.me/${this.username}?start=payments`});
      if (can(e, id, 'guestList')) extras.push(button('👥 Guest list', `g:${e.id}`));
      if (owner) extras.push(button('📨 Message guests', `bm:${e.id}`));
      if (!host && accepted && paidEvent(e) && (!requiresApproval(e) || e.guests[id].approval === 'approved') && e.guests[id].payment?.status !== 'paid') extras.push(button(e.starPrice?'⭐ Pay with Stars':'Payment instructions', `star-terms:${e.id}`));
      if (!host && accepted && (requiresApproval(e) || mode==='tickets')) extras.push(button('🎟 My status', `status:${e.id}`));
      if (can(e, id, 'uploadMedia')) extras.push(button('📎 Add media', `u:${e.id}`));
      if (this.appUrl && can(e, id, 'viewMedia')) extras.push(this.miniButton('🗂 Shared media', `?gallery=${e.id}`));
      if(host && shareUploadLink(e,this.username)){
        rows.push(...paired(extras));extras.length=0;
        const sharing=[{text:'📋 Copy upload link',copy_text:{text:shareUploadLink(e,this.username)}}];
        if(e.qrEnabled!==false)sharing.push(button('▦ Show QR code',`upload-qr:${e.id}`));
        rows.push(sharing);
      }
      if(this.appUrl && host)extras.push(this.miniButton(e.qrEnabled!==false?'Scan tickets':'Check tickets',`?checkin=${e.id}`));
      if(this.appUrl && !host && confirmed(e,e.guests[id]))extras.push(this.miniButton('🎟 Check-in code',`?ticket=${e.id}`));
    }
    if (owner) extras.push(e.cancelled ? button('Delete event', `delete:${e.id}`) : button('Cancel event', `x:${e.id}`));
    rows.push(...paired(extras));
    if(!rsvpOnly && !host)rows.push([button('Remove invitation from My stuff',`invite-leave:${e.id}`)]);
    if(!rsvpOnly)rows.push([button(menu.events, 'nav:events'), button(menu.home, 'nav:home')]);
    const visibility = can(e, id, 'guestList') ? 'Guest names and RSVP comments can be seen in the guest list.' : 'The organiser has kept the guest list private. Your response and comment are shared with the organiser.';
    const location = canSeeLocation(e, id) ? e.location || 'Location to follow' : paidEvent(e) ? requiresApproval(e) ? 'Shared after approval and confirmed payment' : 'Shared after confirmed payment' : requiresApproval(e) ? 'Shared after organiser approval' : 'Shared after acceptance';
    let text = `🎉 ${e.title}${e.cancelled ? ' — CANCELLED' : ''}\n\n🗓 ${this.time(e, id)}\n📍 ${location}\n\n${priceText(e,this.db.preferences[id],this.pricing || this.db.preferences._pricing)}\n\n${[e.inviteMessage,e.description].filter(Boolean).join('\n\n')}\n\n${host ? (owner ? 'You’re the organiser.\n\n' : 'You’re the co-host.\n\n') : mode==='named' ? 'Personal invitation for '+e.guests[id].name+'\n\n'+(accepted ? '✅ Accepted\n\n' : '') : mode==='tickets' ? (accepted ? '🎟 Ticket '+(confirmed(e,e.guests[id]) ? 'confirmed' : 'requested')+'\n\n' : '') : accepted ? '✅ Accepted\n\n' : ''}${closed ? '⏰ Responses closed — deadline passed.\n\n' : ''}${e.responseDeadline ? 'Response deadline: ' + eventTime({ startsAt: e.responseDeadline, timezone: e.deadlineTimezone || e.timezone || 'UTC' }, this.db.preferences[id]?.timezone) + '\n\n' : ''}${counts}${host && mode!=='named' ? '\n\n'+(mode==='tickets' ? 'Ticket link:' : 'Invite people:')+'\n' + this.link(e) : ''}\n\n${visibility} `;
    let invitationEntities=[];
    if(rsvpOnly){
      const deadline=e.responseDeadline ? '⏰ Respond by: '+eventTime({startsAt:e.responseDeadline,timezone:e.deadlineTimezone || e.timezone || 'UTC'},this.db.preferences[id]?.timezone)+'\n'+(closed ? 'Responses closed — deadline passed.\n' : '') : '';
      const content=mode==='named' ? this.namedInvitationContent(e,e.guests[id],id) : null,prefix=e.cancelled ? '🚫 Event cancelled\n' : '';
      const summary=content ? prefix+content.text : `🎉 ${e.title}${e.cancelled ? ' — CANCELLED' : ''}\n\n🗓 ${this.time(e,id)}\n${deadline}📍 ${location}\n${priceText(e,this.db.preferences[id],this.pricing || this.db.preferences._pricing)}\n\n`;
      if(content)invitationEntities=content.entities.map(entity=>({...entity,offset:entity.offset+prefix.length}));
      const limit=e.banner && withBanner ? Math.max(0,1024-summary.length) : 1500;
      const description=[e.inviteMessage,e.description].filter(Boolean).join('\n\n');text=summary+(description.length>limit ? description.slice(0,Math.max(0,limit-1)).replace(/[\uD800-\uDBFF]$/,'')+'…' : description);
    }
    if (!rsvpOnly) {
      const titleEnd = text.indexOf('\n');
      text = text.slice(0, titleEnd) + '\n' + this.updatedAt(e, id) + text.slice(titleEnd);
    }
    if (e.banner && withBanner) {
      const captionContent = text.length <= 1024 ? text : text.slice(0, 940).replace(/[\uD800-\uDBFF]$/, '');
      const caption = captionContent + (text.length > 1024 ? '\n\nTap Full details to read more.' : '');
      if (text.length > 1024) rows.unshift([button('Full details', `details:${e.id}`)]);
      const offset = e.location && canSeeLocation(e, id) ? caption.indexOf('📍 ' + e.location) : -1;
      const entities=[...(offset >= 0 && offset + 3 + e.location.length <= captionContent.length ? [{ type: 'code', offset: offset + 3, length: e.location.length }] : []),...invitationEntities.filter(entity=>entity.offset+entity.length<=captionContent.length)];
      return this.api('sendPhoto', { chat_id: id, photo: e.banner, caption, reply_markup: keyboard(...rows), ...(entities.length ? { caption_entities:entities } : {}) });
    }
    for (let i = 0; i < text.length; i += 3900) {
      const chunk = text.slice(i, i + 3900);
      const offset = e.location && canSeeLocation(e, id) ? chunk.indexOf('📍 ' + e.location) : -1;
      const entities=[...(offset >= 0 && offset + 3 + e.location.length <= chunk.length ? [{ type: 'code', offset: offset + 3, length: e.location.length }] : []),...invitationEntities.filter(entity=>entity.offset>=i && entity.offset+entity.length<=i+chunk.length).map(entity=>({...entity,offset:entity.offset-i}))];
      await this.send(id, chunk, i + 3900 >= text.length ? keyboard(...rows) : undefined, entities.length ? entities : undefined);
    }
  }
  async handle(update) {
    if (update.message?.refunded_payment && update.message.chat?.type === 'private') return refundResult(this,update.message.chat.id,update.message.refunded_payment.telegram_payment_charge_id,true);
    if (update.pre_checkout_query) return this.api('answerPreCheckoutQuery',checkout(this,update.pre_checkout_query));
    if (update.message?.successful_payment && update.message.chat?.type === 'private') return successful(this,update.message);
    if (update.callback_query) return this.callback(update.callback_query);
    const m = update.message;
    if (!m || !m.from || m.from.is_bot) return;
    const id = m.from.id;
    if (m.chat.type !== 'private') return this.send(m.chat.id, `Please use me in a private chat: https://t.me/${this.username}`);
    let text = clean(m.text, 3000);
    const albumAppLink=text.match(/^\/start(?:@\w+)? albumapp_([a-f0-9]{16})$/);
    if(albumAppLink)return this.albumApp(id,this.db.events[albumAppLink[1]]);
    const albumCommand=albumTextAction(text);
    if(albumCommand){const album=currentAlbum(this,id);if(!album)return this.home(id,'Open an album to use its controls.');if(albumCommand.action==='refresh')return this.mediaCard(id,album);return this.callback({from:m.from,data:`${albumCommand.action}:${album.id}${albumCommand.arg?':'+albumCommand.arg:''}`});}
    const progressCommand=parseProgressText(text);if(progressCommand)return progressTextAction(this,id,progressCommand);
    if(text === '/start payments')text='/paysupport';
    if(text === '/start app')text='/app';
    const manageLink=text.match(/^\/start(?:@\w+)? manage_([a-f0-9]{16})$/);
    if(manageLink){this.session(id);return this.callback({from:m.from,data:`a:${manageLink[1]}`});}
    const paymentLink=text.match(/^\/start pay_([a-f0-9]{16})$/);
    if(paymentLink) {const e=this.db.events[paymentLink[1]];return this.allowed(e,id) ? this.paymentInfo(id,e) : this.home(id,'Open your event invitation before paying.');}
    const current = this.db.sessions[id];
    if(current?.step==='broadcast' && !text.startsWith('/') && !Object.values(menu).includes(text)) {
      const event=this.db.events[current.event];
      if(!event || event.owner!==id || event.cancelled){this.session(id);return this.home(id,'This event is unavailable for messages.');}
      if(text==='✖ Cancel'){this.session(id);await this.home(id,'Message cancelled.');return this.card(id,event);}
      if(text==='Done' || text==='📨 Send message')return sendBroadcast(this,id,event);
      return collectBroadcast(this,id,event,m);
    }
    if(text===menu.create){
      this.session(id);
      return this.send(id,'What would you like to create?',keyboard([button('🎉 Event','nav:new'),button('📷 Media album','photos-new')]));
    }
    if(text===menu.account){
      this.session(id);
      const pref=this.db.preferences[id] || {};
      return this.send(id,`My account\nName: ${pref.profileName || name(m.from)}\nTimezone: ${pref.timezone || 'Not set'}\nDisplay currency: ${pref.currency || 'Automatic'}`,this.appUrl ? keyboard([this.miniButton('Edit my account','?tab=settings')]) : homeKeyboard());
    }
    if(text==='📷 Photo sharing' || text==='📷 Create Album'){this.session(id,{step:'photo-title'});return this.prompt(id,'Album name? (up to 100 characters)');}
    if(text==='🗂 My album'){
      this.session(id);
      const albums=Object.values(this.db.events).filter(e=>e.kind==='photos' && !e.cancelled && this.mediaAllowed(e,id));
      await this.home(id,albums.length ? 'Your albums' : 'No albums yet. Tap Create Album to start.');
      for(const album of albums)await this.mediaCard(id,album);
      return;
    }
    if(text==='⚙️ Settings'){
      this.session(id);
      return this.send(id,this.appUrl ? 'Manage your profile, timezone and display currency.' : 'Settings are available in the Mini App when it is configured. Use /help for help.',this.appUrl ? keyboard([this.miniButton('Open settings','?tab=settings')]) : homeKeyboard());
    }
    if(text===menu.new)return startChatCreation(this,id);
    const navigation = { [menu.stuff]: '/stuff', [menu.new]: '/new', [menu.events]: '/events', [menu.help]: '/help', [menu.home]: '/start', [menu.cancel]: '/cancel', [menu.app]: '/app', [menu.picker]: '/picker', [menu.pending]: '/pending' };
    if (['📱 Open app','📱 Open planner','📱 Open XEvents planner'].includes(text)) text = '/app';
    if (navigation[text]) text = navigation[text];
    else if (current && text === menu.name && current.step === 'name') text = '/skip';
    else if (current && text === menu.skip && ['phone', 'description', 'inviteMessage', 'comment', 'banner', 'cohostLabel'].includes(current.step)) text = '/skip';
    else if (current && text === menu.done && current.step === 'upload') text = '/done';
    const command = text.split(/\s/)[0].split('@')[0];
    if(command==='/refresh'){
      const delivery=Object.values(this.db.preferences[id]?.mediaDelivery || {}).some(state=>Object.keys(state.pending || {}).length || Object.keys(state.jobs || {}).length || state.received?.length);
      if(delivery)return refreshMedia(this,id);
      if(current?.step==='upload')return this.uploadStatus(id,current.event);
      if(current)return this.prompt(id,'Your current input is unchanged. Continue below, or use /cancel to leave this step.');
      return refreshMedia(this,id);
    }
    if (command === '/paysupport' || command === '/terms') {
      await this.send(id,'Paid events can use Stars, bank transfers or external payment links. Event terms are shown before payment. Cancelling a Stars event requests a full refund; organisers handle bank and external-link refunds directly. For payment help, send /paysupport followed by your question. Telegram support cannot handle purchases through this bot.');
      for(const [uid,pref] of Object.entries(this.db.preferences))for(const order of Object.values(pref.starOrders || {}))if(order.owner===id || Number(uid)===id){
        await this.send(id,order.title+' · '+order.amount+' Stars · '+order.status, order.owner===id && ['paid','refund_failed'].includes(order.status)?keyboard([button('Full refund',`sr:${uid}:${order.id}`)]):undefined);
        if(Number(uid)===id && command==='/paysupport')await this.send(order.owner,'Payment support request for '+order.title+' from '+name(m.from)+' (Telegram ID '+id+').\n'+(text.slice(command.length).trim() || 'Please contact this guest about their payment.'));
      }
      for(const [uid,pref] of Object.entries(this.db.preferences))for(const record of Object.values(pref.manualPayments || {}))if(record.owner===id || Number(uid)===id){
        await this.send(id,record.title+' · '+record.price+' · '+record.status);
        if(Number(uid)===id && command==='/paysupport')await this.send(record.owner,'Manual payment support requested for '+record.title+' by '+name(m.from)+'.\n'+text.slice(command.length).trim());
      }
      return;
    }
    if (command === '/pending') { this.session(id); return this.pendingInvitations(id); }
    if (command === '/app' && this.appUrl) {
      await this.api('setChatMenuButton',{chat_id:id,menu_button:{type:'web_app',text:'App',web_app:{url:this.appUrl}}}).catch(()=>{});
      return this.send(id, 'Use the built-in App button beside the message field.', current ? this.inputKeyboard(current) : homeKeyboard());
    }
    if (command === '/picker' && this.appUrl) {
      if (!current || !(current.step === 'when' || (current.step === 'edit' && current.field === 'when'))) return this.home(id, 'Start creating an event or edit an event’s time first.');
      current.token ||= randomBytes(12).toString('hex');
      return this.send(id, 'Choose a date, time, and timezone in the picker.', keyboard([this.miniButton(menu.picker, `?mode=picker&session=${current.token}`)]));
    }
    if (command === '/cancel') { this.session(id); return this.home(id, 'Input cancelled. Choose what you’d like to do next.'); }
    if (command === '/start') {
      if (this.appUrl) await this.api('setChatMenuButton', { chat_id: id, menu_button: { type: 'web_app', text: 'App', web_app: { url: this.appUrl } } });
      this.session(id);
      const photoMatch=text.match(/^\/start(?:@\w+)? p_([a-f0-9]{32})$/);
      if(photoMatch){
        const e=Object.values(this.db.events).find(e=>e.kind==='photos' && !e.cancelled && !e.sharingDisabled && e.viewToken===photoMatch[1]);
        if(!e || mediaRevoked(e,id))return this.home(id,'This photo-sharing link is unavailable.');
        this.db.preferences[id] ||= {};this.db.preferences[id].mediaAccess ||= {};
        if(!this.mediaCan(e,id,'uploadMedia'))this.db.preferences[id].mediaAccess[e.id]=photoMatch[1];
        return this.mediaCard(id,e);
      }
      const uploadMatch = text.match(/^\/start(?:@\w+)? (u_([a-f0-9]{32})|a_([a-f0-9]{16}))$/);
      if (uploadMatch) {
        const e = uploadMatch[2] ? Object.values(this.db.events).find(e => e.uploadToken === uploadMatch[2] && uploadLink(e, this.username)) : this.db.events[uploadMatch[3]];
        if (!e || e.cancelled || mediaRevoked(e,id) || (!uploadMatch[2] && (!this.mediaAllowed(e, id) || !this.mediaCan(e, id, 'uploadMedia')))) return this.home(id, 'This upload link is unavailable.');
        if (uploadMatch[2]) { this.db.preferences[id] ||= {}; this.db.preferences[id].mediaAccess ||= {}; this.db.preferences[id].mediaAccess[e.id] = uploadMatch[2]; }
        this.session(id, { step: 'media', event: e.id });
        return this.mediaCard(id,e);
      }
      const bannerMatch = text.match(/^\/start(?:@\w+)? b_([a-f0-9]{16})$/);
      if (bannerMatch) { const event = this.db.events[bannerMatch[1]]; if (isManager(event,id) && !event.cancelled) { this.session(id, { step: 'banner', event: event.id }); return this.prompt(id, 'Send a photo for your event banner, or tap Skip.'); } return this.home(id, 'Only event hosts can add a banner.'); }
      const cohost=text.match(/^\/start(?:@\w+)? c_([a-f0-9]{16})_([a-f0-9]{32})$/);
      if(cohost){
        const e=this.db.events[cohost[1]];let identity;
        if(e?.kind==='photos' && e.sharingDisabled && e.owner!==id)return this.home(id,'This album is private to its creator.');
        try{identity=claimCohost(e,cohost[2],m.from);}catch(error){return this.home(id,error.message);}
        await this.home(id,`You are now co-host of ${e.title}. Open My events to manage it.`);
        const entry=cohostEntries(e).find(item=>item.status==='active' && item.cohost?.id===identity.id);
        await this.send(e.owner,`${identity.name} · ${identity.username?'@'+identity.username:'No Telegram username'} · ID ${identity.id}\nis now co-host of ${e.title}.${entry?.label?'\nLink: '+entry.label:''}`,keyboard([button('Manage co-hosts',`cohost:${e.id}`)])).catch(()=>{});
        return this.card(id,e);
      }
      const personal=text.match(/^\/start(?:@\w+)? i_([a-f0-9]{16})_([a-f0-9]{32})$/);
      if(personal){const e=this.db.events[personal[1]];if(isManager(e,id))return this.card(id,e);try{claimInvitation(e,personal[2],id);}catch(error){return this.home(id,error.message);}if(this.db.preferences[id]?.hiddenEvents)delete this.db.preferences[id].hiddenEvents[e.id];return this.card(id,e);}
      const match = text.match(/^\/start(?:@\w+)? e_([a-f0-9]{16})$/);
      if (match) {
        const e = this.db.events[match[1]];
        if (!e) return this.send(id, 'This invitation is unavailable. Ask the organiser for a new link.');
        if(e.kind==='photos')return this.mediaCard(id,e);
        if(invitationMode(e)==='named' && !isManager(e,id) && !e.guests[id])return this.home(id,'Ask the organiser for your personal invitation link.');
        if(!isManager(e,id) && !invitationAvailable(e,id))return this.home(id,'This invitation has already been used by another guest. Ask the organiser for your own link.');
        if (!e.cancelled && !isManager(e,id) && !e.guests[id]) e.guests[id] = { name: name(m.from), status: 'later', comment: '', answers: [], phone: '' };
        if(this.db.preferences[id]?.hiddenEvents)delete this.db.preferences[id].hiddenEvents[e.id];
        return this.card(id, e);
      }
      return this.home(id);
    }
    if (command === '/help') { this.session(id); return this.home(id, 'Tap Create and choose Event or Media album. My stuff shows your events and albums.'+(this.appUrl ? '\nUse the built-in App button for the full planner.' : '')+'\nFor events, pick a date, time and location, then review and create. More options adds named invitations, a banner, reminders and guest settings.'); }
    if (command === '/events' || command === '/stuff') {
      this.session(id);
      const all=Object.values(this.db.events);
      const albums=command==='/stuff' ? all.filter(e=>e.kind==='photos' && !e.cancelled && this.mediaAllowed(e,id)) : [];
      const events = all.filter(e => e.kind!=='photos' && this.allowed(e, id) && !e.cancelled && (isManager(e,id) || !this.db.preferences[id]?.hiddenEvents?.[e.id] && e.guests[id]?.status !== 'no'));
      if (!events.length && !albums.length) return this.home(id, 'Nothing here yet. Tap Create to make an event or media album, or open an invitation.');
      if(command==='/stuff'){
        const items=[...events.map(e=>button('Event: '+e.title,`v:${e.id}`)),...albums.map(e=>button('Media album: '+e.title,`v:${e.id}`)),...events.filter(e=>e.permissions?.viewMedia===true && this.mediaCan(e,id,'viewMedia')).map(e=>button('Media album: '+e.title,`m:${e.id}:0`))];
        await this.home(id,'Your stuff — choose an event or media album below.');
        for(let index=0;index<items.length;index+=30)await this.send(id,index ? 'More of your stuff:' : 'What would you like to open?',keyboard(...items.slice(index,index+30).map(item=>[item])));
        return;
      }
      await this.home(id, '📅 Your events — tap Open event below.');
      for (const group of ['Upcoming events', 'Past events', 'Date not set', 'Cancelled events']) {
        const entries = events.filter(e => eventGroup(e) === group).sort((a,b) => group === 'Past events' ? Date.parse(b.startsAt)-Date.parse(a.startsAt) : Date.parse(a.startsAt)-Date.parse(b.startsAt));
        if (!entries.length) continue;
        await this.send(id, group);
        for (const e of entries) await this.send(id, `${e.cancelled ? '🚫' : '🎉'} ${e.title}\n${this.time(e, id)}\n${priceText(e,this.db.preferences[id],this.pricing || this.db.preferences._pricing)}`, keyboard([button('Open event', `v:${e.id}`)], ...(upcoming(e) ? [[button('🔔 Set reminder', `reminder:${e.id}`)]] : [])));
      }
      return;
    }
    if (command === '/new') {
      this.session(id, { step: 'title', draft: {invitationMode:'tickets',askPhone:false,askComments:false,qrEnabled:false} });
      return this.prompt(id, 'Let’s create your event. What is its name? (up to 100 characters)');
    }
    if (text.startsWith('/') && command !== '/skip' && command !== '/done') return this.send(id, 'Choose a menu button, or tap Cancel input to leave this step.', current ? this.inputKeyboard(current) : homeKeyboard());
    const s = this.db.sessions[id];
    if (!s) return this.home(id, 'Choose Create or My stuff below.');
    if(s.step==='photo-title'){
      if(!text || text.length>100)return this.prompt(id,'Use a collection name of 1–100 characters.');
      const collection=photoCollection(text,id);this.db.events[collection.id]=collection;this.session(id);
      await this.home(id,'Photo collection ready. Share a viewer or contributor link.');return this.mediaCard(id,collection);
    }
    if(s.flow==='chat-create')return chatCreationMessage(this,id,typeof m.text==='string'?m.text.trim():text,s,m);
    if (s.step === 'banner') {
      const target = s.draft || this.db.events[s.event];
      if (!target || (!s.draft && (!isManager(target,id) || target.cancelled))) { this.session(id); return this.home(id, 'This event is unavailable.'); }
      if (text !== '/skip' && !m.photo) return this.prompt(id, 'Send a photo as your banner, or tap Skip.');
      if (m.photo) target.banner = m.photo.at(-1).file_id;
      if (s.draft) { s.step = 'permissions'; return this.creationPermissions(id, s); }
      this.session(id); await this.home(id, m.photo ? '✅ Banner saved.' : 'Banner unchanged.'); return this.card(id, target);
    }
    if (s.draft) return this.create(id, text, s);
    const e = this.db.events[s.event];
    if(s.step==='cohostLabel'){
      if(!e || e.owner!==id || e.cancelled){this.session(id);return this.home(id,'Only the event owner can create co-host links.');}
      if(text!=='/skip' && (!text || text.length>80))return this.prompt(id,'Label up to 80 characters, or tap Skip.');
      let entry;
      try{entry=createCohostInvite(e,id,text==='/skip'?'':text);}catch(error){this.session(id);return this.home(id,error.message);}
      this.session(id);await this.home(id,'Co-host link created.');return this.cohostEntryCard(id,e,entry.id);
    }
    const linkUploader = s.step === 'upload' && e && s.uploadToken && s.uploadToken === e.uploadToken && !!uploadLink(e, this.username);
    if ((!this.allowed(e, id) && !linkUploader) || e.cancelled || e.kind==='photos' && (s.step!=='upload' || !this.mediaCan(e,id,'uploadMedia'))) { this.session(id); return this.send(id, 'This event is no longer available for changes.'); }
    const g = e.guests[id];
    if (s.response && isManager(e,id)) { this.session(id); return this.card(id, e); }
    if (s.response && responsesClosed(e)) { this.session(id); await this.home(id, 'The response deadline has passed.'); return this.card(id, e); }
    if (s.step === 'upload') {
      if ((!s.uploadToken && !can(e, id, 'uploadMedia')) || (s.uploadToken && !linkUploader)) { this.session(id); return this.home(id, 'The organiser has disabled these uploads.'); }
      if (command === '/done') {
        this.session(id);
        this.db.preferences[id] ||= {};this.db.preferences[id].lastUploadEvent=e.id;
        const own=e.media.filter(file=>file.by===id);
        const saved=s.uploadBatch ? own.filter(file=>file.uploadBatch===s.uploadBatch).length : undefined;
        if(this.durableMediaDelivery)return this.uploadStatus(id,e.id,this.uploadReceipt,saved);
        await this.api('sendMessage',{chat_id:id,text:`✅ Uploads finished: ${saved===undefined?own.length+' of your files saved in this collection':saved+' saved in this upload'}. Only files received and saved are counted. If any are missing, use Add media to send them again.`,reply_markup:homeKeyboard(),__uploadNotice:true});
        return this.uploadStatus(id,e.id);
      }
      const media = uploadedMedia(m);
      if (!media) return this.prompt(id, 'Send a photo, video, or file. Tap Finish uploads when finished.');
      e.media.push({ id: randomBytes(6).toString('hex'), uploadBatch:s.uploadBatch, type: media.type, fileId: media.file.file_id, mimeType:media.file.mime_type || null,thumbnail:media.file.thumbnail?.file_id || media.file.thumb?.file_id || null,size: media.file.file_size || null, filename: media.file.file_name || media.type, caption: clean(m.caption, 700), by: id, name: g?.name || name(m.from), at: new Date().toISOString() });
      e.mediaUpdatedAt=e.media.at(-1).at;
      s.uploads = (s.uploads || 0) + 1;
      await notifyMediaFollowers(this,e,e.media.at(-1));
      return;
    }
    if (s.step === 'edit') {
      if (!isManager(e,id)) return;
      const limit = s.field === 'title' ? 100 : s.field === 'description' ? 1500 : s.field==='inviteMessage' ? 1000 : 300;
      if (!text || text.length > limit) return this.send(id, `Enter text up to ${limit} characters.`);
      e[s.field] = text;
      if (s.field === 'when') { delete e.startsAt; delete e.timezone; delete e.localDate; delete e.localTime; delete e.endsAt; delete e.durationMinutes; delete e.endMode; delete e.endDate; delete e.endTime; }
      this.session(id); await this.home(id, '✅ Event updated.'); await this.notify(e, `📣 ${e.title}: the organiser updated ${s.field}. Tap My events for the latest details.`); return this.card(id, e);
    }
    if (s.step === 'name') {
      if (isManager(e,id)) { this.session(id); return this.card(id, e); }
      if (!text || text.length > 100) return this.prompt(id, 'Enter a name up to 100 characters, or tap Use Telegram name.');
      s.response.name = command === '/skip' ? name(m.from) : text;
      if (asksParticipantCount(e)) {
        s.step = 'participants';
        return this.participantPicker(id,e);
      }
      s.response.participants = 1;
      return this.afterIdentity(id,e,s);
    }
    if (s.step === 'participants') {
      if (!/^(?:[1-9]|10)$/.test(text)) return this.participantPicker(id,e);
      return this.chooseParticipants(id,e,s,Number(text));
    }
    if(s.step==='participantConfirm')return this.participantConfirmation(id,e,s);
    if (s.step === 'phone') {
      if(!asksPhone(e))return this.afterIdentity(id,e,s);
      if (m.contact && m.contact.user_id !== id) return this.prompt(id, 'Please share your own contact, type your number, or tap Skip.');
      const phone = m.contact?.phone_number || text;
      if (command !== '/skip' && !/^\+?[\d\s().-]{5,30}$/.test(phone)) return this.prompt(id, 'Enter a valid phone number or tap Skip.');
      s.response.phone = command === '/skip' ? '' : phone;
      s.step = 'question'; s.index = 0;
      await this.send(id, 'Phone choice saved. Your number is visible only to the organiser.');
      return this.nextQuestion(id, e, s);
    }
    if (s.step === 'question') {
      return this.nextQuestion(id, e, s);
    }
    if (s.step === 'comment') {
      if (isManager(e,id)) { this.session(id); return this.card(id, e); }
      if (!text || text.length > 1000) return this.prompt(id, 'Enter a comment up to 1,000 characters or tap Skip.');
      if (s.response) {
        s.response.comment = command === '/skip' ? '' : text;
        return this.saveResponse(id, e, s.response);
      } else { this.session(id); return this.send(id, 'Choose an RSVP to update your comment.'); }
    }
  }
  async create(id, text, s) {
    if(s.step==='guestNames'){try{Object.assign(s.draft,invitationSettings({invitationMode:'named',guestNames:text,isPublic:false},s.draft));}catch(error){return this.prompt(id,error.message);}s.step='permissions';return this.creationPermissions(id,s);}
    if (s.step === 'permissions') return this.creationPermissions(id, s);
    const prompts = { title: ['when', 'When is the event? Include date, time, and timezone (for example: 24 October 2026, 6pm Australia/Sydney).'], when: ['location', 'Where is it? Enter an address, meeting point, or online link.'], location: ['description', 'Describe your event, or tap Skip.'], description: ['inviteMessage', 'Invitation message? Type your message, or tap Skip.'] };
    if (!text) return this.send(id, 'Please enter text.');
    if (s.step === 'inviteMessage' || s.step === 'questions') {
      if(text!=='/skip' && text.length>1000)return this.prompt(id,'Use an invitation message up to 1,000 characters.');
      s.draft.inviteMessage = s.step==='inviteMessage' && text!=='/skip' ? text : '';s.draft.questions=[];s.draft.permissions = permissions(s.draft); s.step = 'permissions'; s.token = randomBytes(6).toString('hex');
      await this.send(id, 'Choose Ticket link or Named invitations, then configure guest options below.', reply([menu.cancel]));
      return this.creationPermissions(id, s);
    }
    const limit = s.step === 'title' ? 100 : s.step === 'description' ? 1500 : 300;
    if (text.length > limit || (text === '/skip' && s.step !== 'description')) return this.send(id, `Enter ${s.step} up to ${limit} characters.`);
    s.draft[s.step] = text === '/skip' ? '' : text;
    const [next, prompt] = prompts[s.step]; s.step = next; return this.prompt(id, prompt);
  }
  async afterIdentity(id,e,s){
    if(asksPhone(e)){s.step='phone';return this.prompt(id,'Phone number? Only the organiser sees it. Or tap Skip.');}
    s.response.phone = '';s.step='question';s.index=0;return this.nextQuestion(id,e,s);
  }
  async nextQuestion(id, e, s) {
    if(!asksComments(e))return this.saveResponse(id,e,s.response);
    s.step = 'comment'; return this.prompt(id, `Comment? ${permissions(e).guestList ? 'Visible in the guest list.' : 'Only the organiser sees it.'} Or tap Skip.`);
  }
  async notify(e, text) {
    for (const uid of new Set([...Object.keys(e.guests).map(Number),...cohostIds(e)].filter(Number.isSafeInteger))) if (uid !== e.owner) await this.send(uid, text).catch(() => {});
  }
  async endEvent(id, e, remove = false) {
    if (!e || e.owner !== id) throw new Error('Only the organiser can do that.');
    for (const [uid,pref] of Object.entries(this.db.preferences)) for (const order of Object.values(pref.starOrders || {})) if(order.event===e.id) await requestRefund(this,uid,order);
    const wasCancelled = e.cancelled;
    e.cancelled = true;
    if (remove) delete this.db.events[e.id];
    for (const [uid, session] of Object.entries(this.db.sessions)) if (session.event === e.id) delete this.db.sessions[uid];
    if (!wasCancelled || remove) for (const [uid, guest] of Object.entries(e.guests)) {
      if (Number(uid) !== e.owner && ['yes', 'maybe'].includes(guest.status)) await this.home(Number(uid), `🚫 ${e.title} has been ${remove ? 'deleted' : 'cancelled'} by the organiser. The event will no longer take place.`);
    }
    if(!wasCancelled || remove)for(const uid of cohostIds(e))if(uid!==e.owner && !['yes','maybe'].includes(e.guests[uid]?.status))await this.home(uid,`🚫 ${e.title} has been ${remove ? 'deleted' : 'cancelled'} by the owner.`).catch(()=>{});
    await this.home(id, remove ? 'Event deleted. Accepted and tentative guests were notified.' : 'Event cancelled. Accepted and tentative guests were notified.');
  }
  async deleteAlbum(id,e){
    if(e?.kind!=='photos' || e.owner!==id)return this.send(id,'Only the album owner can delete this media album.');
    delete this.db.events[e.id];
    for(const [uid,session] of Object.entries(this.db.sessions))if(session.event===e.id)delete this.db.sessions[uid];
    for(const preference of Object.values(this.db.preferences)){
      if(preference.mediaAccess)delete preference.mediaAccess[e.id];
      if(preference.mediaDelivery)delete preference.mediaDelivery[e.id];
    }
    return this.home(id,'Media album deleted. Its sharing links no longer work. Files already sent to Telegram chats remain there.');
  }
  async callback(q) {
    if((q.data || '').startsWith('cc:'))return chatCreationCallback(this,q);
    const id = q.from.id;
    const [action, eid, arg, version] = (q.data || '').split(':');
    const e = this.db.events[eid];
    if(q.id)await this.api('answerCallbackQuery', { callback_query_id: q.id,...(action==='upload-status'?{__uploadNotice:true}:{}) }).catch(() => {});
    if(action==='album-app')return this.albumApp(id,e);
    if(action==='media-stop')return progressTextAction(this,id,{event:eid,job:arg,cancel:true});
    if(action==='media-cancel')return cancelMedia(this,id,e,arg);
    if(action==='upload-status')return this.uploadStatus(id,eid,q.message);
    if(['album-open','album-share','album-share-set','album-more'].includes(action))return albumMenuCallback(this,id,e,action,arg);
    if(action==='media-get' || action==='media-follow' || action==='media-retry'){
      if(!e || e.cancelled || !this.mediaAllowed(e,id) || !this.mediaCan(e,id,'viewMedia'))return this.home(id,'This media link is unavailable.');
      if(action==='media-get')resumeMediaForExplicitRequest(this,id);
      const state=mediaDeliveryState(this.db,id,e.id);
      if(action==='media-retry'){
        const unknown=Object.entries(state.uncertain || {}).filter(([mid,token])=>state.pending[mid]===token).map(([mid])=>mid);
        if(!unknown.length)return refreshMedia(this,id);
        if(arg!=='confirm')return this.send(id,`Delivery of ${unknown.length} files is unconfirmed. Check your chat first. Retrying may send copies of files that already arrived.`,keyboard([button('Retry unconfirmed files',`media-retry:${e.id}:confirm`),button('Keep waiting',`v:${e.id}`)]));
        for(const mid of unknown){delete state.pending[mid];delete state.uncertain[mid];if(state.uncertainReason)delete state.uncertainReason[mid];if(state.cancelled)delete state.cancelled[mid];}
        this.resumeMedia?.(id);const files=visibleMedia(this.db,e,id).filter(file=>unknown.includes(file.id));const queued=await queueMediaFiles(this,id,e,files);if(this.durableMediaDelivery){startProgress(this,id,e,files);return;}await this.send(id,`${queued} files processed.`);return this.mediaCard(id,e);
      }
      if(action==='media-follow'){
        if(!['on','off'].includes(arg))return this.mediaCard(id,e);
        state.follow=arg==='on';state.followToken=randomBytes(8).toString('hex');
        await this.send(id,state.follow?'Following this album. New media will be sent to your Telegram chat.':'Follow is off. New media will no longer be sent automatically.');
      }else{
        if(!['all','new'].includes(arg))return this.mediaCard(id,e);
        const received=new Set(state.received),files=visibleMedia(this.db,e,id).filter(file=>arg==='all' || !received.has(file.id));
        const queued=await queueMediaFiles(this,id,e,files);if(this.durableMediaDelivery){startProgress(this,id,e,files);return;}await this.send(id,`${queued} files processed.`);return this.mediaCard(id,e);
      }
      return this.mediaCard(id,e);
    }
    if(['album-danger','album-disable','album-regenerate','album-access-confirm'].includes(action)){
      if(e?.kind!=='photos' || e.owner!==id || e.cancelled)return this.send(id,'Only the creator can change album sharing.');
      if(action==='album-danger')return this.send(id,`Danger zone · ${e.title}\n${e.sharingDisabled?'Private to you. Regenerating links enables sharing again.':'Sharing changes revoke all current viewer and contributor access.'}\nPreviously downloaded or sent copies cannot be recalled.`,keyboard(...(!e.sharingDisabled?[[button('Disable album',`album-disable:${e.id}`)]]:[]),[button('Regenerate sharing links',`album-regenerate:${e.id}`)],[button('Delete media album',`album-delete:${e.id}`)],[button('Back to album',`v:${e.id}`)]));
      if(action!=='album-access-confirm'){
        const operation=action==='album-disable'?'disable':'regenerate';
        return this.send(id,operation==='disable'?'Disable shared access? All current viewers and contributors will lose access, and old links and their upload sessions will stop working. Only you will retain access. Uploaded files are kept.':'Regenerate both sharing links? Old links, current viewer/contributor access and their upload sessions will stop working. Sharing will be enabled with new links; people must join again.',keyboard([button('Confirm',`album-access-confirm:${e.id}:${operation}:${e.albumAccessVersion || 0}`),button('Keep current access',`v:${e.id}`)]));
      }
      try{changeAlbumAccess(this.db,id,e,{action:arg,confirm:true,version:Number(version)});await this.send(id,arg==='disable'?'Album disabled. Only you can access it.':'New sharing links created. Old links and access are revoked.');return this.mediaCard(id,e);}catch(error){return this.send(id,error.message);}
    }
    if(['album-leave','album-leave-confirm','invite-leave','invite-hide','invite-withdraw'].includes(action)){
      try{
        if(action.startsWith('album-')){
          if(e?.kind!=='photos' || isManager(e,id) || !this.mediaAllowed(e,id))return this.send(id,'Open an album you have joined first.');
          if(action==='album-leave')return this.send(id,'Leave this media album? It will disappear from My stuff. Your uploaded files remain. You can rejoin using a valid sharing link.',keyboard([button('Leave album',`album-leave-confirm:${e.id}`),button('Keep album',`v:${e.id}`)]));
          leaveAlbum(this.db,id,e);return this.home(id,'You left the media album. Your uploaded files were kept.');
        }
        if(!e || e.kind==='photos' || isManager(e,id) || !this.allowed(e,id))return this.send(id,'Open your invitation first.');
        if(action==='invite-leave'){
          const active=!e.cancelled && eventGroup(e)!=='Past events';
          return this.send(id,active ? 'Remove this invitation from My stuff? You can keep your RSVP, or cancel it and notify the organiser. Paid bookings, check-ins and response deadlines still apply.' : 'Remove this past invitation from My stuff? Its RSVP and history will be kept. No notification will be sent.',keyboard([button('Remove only · keep RSVP',`invite-hide:${e.id}`)],...(active?[[button('Cancel RSVP & notify',`invite-withdraw:${e.id}:${e.guests[id]?.responseVersion || 0}`)]]:[]),[button('Keep invitation',`v:${e.id}`)]));
        }
        await removeInvitation(this,id,e,{notify:action==='invite-withdraw',version:Number(arg)});
        return this.home(id,'Invitation removed from My stuff. Saved records were kept.');
      }catch(error){return this.send(id,error.message);}
    }
    if(action==='album-members'){
      if(e?.kind!=='photos' || e.owner!==id || e.cancelled)return this.send(id,'Only the album owner can view this access list.');
      const members=this.albumMembersFor ? await this.albumMembersFor(e) : albumMembers(e,this.db.preferences,this.db.users);
      const groups=['viewer','contributor'].map(role=>{const names=members.filter(member=>member.role===role);return `${role==='viewer'?'Viewers':'Contributors'} (${names.length})\n${names.length?names.map(member=>'• '+member.name).join('\n'):'None yet'}`;});
      return this.long(id,`${e.title}\n\n${groups.join('\n\n')}\n\nShows current access from opened links, not everyone who received a link. Contributors may not have uploaded yet.`,keyboard([button('Back to album',`v:${e.id}`)]));
    }
    if(['album-delete','album-delete-confirm'].includes(action)){
      if(e?.kind!=='photos' || e.owner!==id)return this.send(id,'Only the album owner can delete this media album.');
      if(action==='album-delete')return this.send(id,`Permanently delete media album “${e.title}” and its saved media references? Sharing links will stop working. Files already sent to Telegram chats will remain.`,keyboard([button('Yes, delete album',`album-delete-confirm:${e.id}`)],[button('Keep album',`v:${e.id}`)]));
      return this.deleteAlbum(id,e);
    }
    if(action==='bm-undo')return undoBroadcast(this,id,eid);
    if(action==='upload-qr'){
      const link=e && shareUploadLink(e,this.username);
      if(!e || !isManager(e,id) || !link || e.qrEnabled===false)return this.send(id,'Upload QR code is unavailable.');
      return this.api('sendPhoto',{chat_id:id,__photoUpload:qrPhoto(link),caption:`${e.title}\nScan to add event photos and files.`,reply_markup:keyboard([{text:'📋 Copy upload link',copy_text:{text:link}}])});
    }
    if(['bm','bm-group','bm-type','bm-send','bm-cancel'].includes(action)) {
      if(!e || e.owner!==id || e.cancelled)return this.send(id,'Only the creator of an active event can message guests.');
      if(action==='bm')return startBroadcast(this,id,e);
      const s=this.db.sessions[id];
      if(s?.step!=='broadcast' || s.event!==eid || (['bm-group','bm-type'].includes(action) ? version!==s.token : arg!==s.token))return this.send(id,'These message controls have expired. Open Message guests again.');
      if(action==='bm-group')return toggleBroadcast(this,id,e,arg,q.message);
      if(action==='bm-type')return chooseBroadcastType(this,id,e,arg,q.message);
      if(action==='bm-cancel'){this.session(id);await this.home(id,'Message cancelled.');return this.card(id,e);}
      return sendBroadcast(this,id,e);
    }
    if (action === 'sr' || action === 'src') {
      const order=orderFor(this.db,eid,arg);
      if (!order || order.owner !== id || !['paid','refund_failed'].includes(order.status)) return this.send(id,'No refundable payment is available.');
      if(action==='sr')return this.send(id,`Refund all ${order.amount} Stars for ${order.title}?`,keyboard([button('Confirm refund',`src:${eid}:${arg}`),button('Keep payment','nav:home')]));
      await requestRefund(this,eid,order);return this.send(id,'Full refund requested. Telegram confirmation will follow.');
    }
    if (['pc', 'pd', 'pb'].includes(action)) {
      const s = this.db.sessions[id];
      if (!s?.draft || s.step !== 'permissions' || s.token !== eid) return this.send(id, 'These creation buttons have expired. Use the latest buttons or start a new event.');
      if (action === 'pb') { s.step = 'banner'; return this.prompt(id, 'Send a photo for your event banner, or tap Skip.'); }
      if(arg==='mode-tickets'){s.draft.invitationMode='tickets';s.draft.oneTimeInvite=false;delete s.draft.invitees;return this.creationPermissions(id,s);}
      if(arg==='mode-named'){if(s.draft.requireApproval===true)s.draft.hideLocation=true;s.draft.invitationMode='named';s.draft.oneTimeInvite=true;s.draft.isPublic=false;s.draft.requireApproval=false;s.draft.askParticipantCount=false;s.step='guestNames';return this.prompt(id,'Guest names, one per line. Alex = ? asks; Alex = 2! confirms; Alex = 2 allows changes; Alex = 2* fixes two places. Max 10.');}
      if (arg === 'defaultReminder') { const index = reminderOptions.indexOf(s.draft.defaultReminder || 0); s.draft.defaultReminder = reminderOptions[(index + 1) % reminderOptions.length]; }
      if (action === 'pd') return this.finishCreation(id, s);
      if (Object.hasOwn(permissionLabels, arg)) s.draft.permissions[arg] = !s.draft.permissions[arg];
      if(arg==='oneTimeInvite')s.draft.oneTimeInvite=!oneTimeInvites(s.draft);
      if (['requireApproval', 'hideLocation', 'askParticipantCount','askPhone','askComments','qrEnabled'].includes(arg) && !(invitationMode(s.draft)==='named' && ['requireApproval','askParticipantCount'].includes(arg))) s.draft[arg] = !s.draft[arg];
      if (arg === 'isPublic') {if(invitationMode(s.draft)==='named')return this.send(id,'Named invitations are private.');s.draft.isPublic = !s.draft.isPublic;}
      if (arg === 'allowLinkUploads') { s.draft.allowLinkUploads = !s.draft.allowLinkUploads; s.draft.uploadToken = s.draft.allowLinkUploads ? randomBytes(16).toString('hex') : null; }
      return this.creationPermissions(id, s);
    }
    if(action==='nav' && eid==='new')return startChatCreation(this,id);
    if(action==='photos-new'){this.session(id,{step:'photo-title'});return this.prompt(id,'Photo collection name? (up to 100 characters)');}
    if(action==='photo-names'){
      if(e?.kind!=='photos' || e.owner!==id || e.cancelled)return this.home(id,'Only the collection owner can change this setting.');
      e.showUploaders=!showsUploaders(e);e.mediaUpdatedAt=new Date().toISOString();return this.mediaCard(id,e);
    }
    if (action === 'nav' && ['home', 'events', 'pending'].includes(eid)) return this.handle({ message: { from: q.from, chat: { id, type: 'private' }, text: { home: '/start', events: '/events', pending: '/pending' }[eid] } });
    if (action === 'media-add') {
      if (!this.mediaAllowed(e,id) || e.cancelled || !this.mediaCan(e,id,'uploadMedia')) return this.home(id,'The organiser has disabled these uploads.');
      const token=this.db.preferences[id]?.mediaAccess?.[e.id];
      this.session(id,{step:'upload',event:e.id,mediaOnly:true,uploads:0,uploadToken:token===e.uploadToken ? token : null});
      return this.prompt(id,'Send photos, videos, or files, then tap Finish uploads.');
    }
    if(e?.kind==='photos'){
      if(!['m','v','remove'].includes(action) || !this.mediaAllowed(e,id) || action==='remove' && e.owner!==id)return this.home(id,'Use the photo collection buttons.');
      if(action==='v')return this.mediaCard(id,e);
    }
    if (!this.allowed(e, id) && !(e?.kind==='photos' && action==='m' && this.mediaCan(e,id,'viewMedia'))) return this.send(id, 'Open a valid invitation link first.');
    if (action === 'star-terms') return this.paymentInfo(id,e);
    if(action==='manual-report')return manualReport(this,id,e);
    if(action==='manual-confirm' || action==='manual-clear' || action==='manual-clear-confirm'){
      if(e.owner!==id)return this.send(id,'Only the organiser can confirm or clear payments.');
      const uid=Number(arg);
      if(action==='manual-confirm')return manualConfirm(this,id,e,uid);
      if(action==='manual-clear')return this.send(id,'Clear this manual payment confirmation? This does not refund money. Handle any refund through your bank or provider first.',keyboard([button('Clear record',`manual-clear-confirm:${e.id}:${uid}`),button('Keep record',`v:${e.id}`)]));
      return manualConfirm(this,id,e,uid,true);
    }
    if (action === 'star-pay') return invoice(this,id,e,true);
    if(action==='status' && paidEvent(e) && (!requiresApproval(e) || e.guests[id]?.approval==='approved') && !confirmed(e,e.guests[id]))return this.paymentInfo(id,e);
    if (e.cancelled && !['delete', 'delete-confirm','cohost','co-entry','co-remove','co-revoke'].includes(action)) return this.card(id, e);
    const ownerActions=['x','z','rotate','delete','delete-confirm','cohost','co-entry','co-create','co-new','co-remove','co-revoke'];
    if(ownerActions.includes(action) && e.owner!==id)return this.send(id,'Only the event owner can do that.');
    const hostActions = ['h', 'a', 'edit', 'remove', 'permissions', 'toggle', 'approve', 'reject', 'banner','invite-links','invite-copy'];
    if (hostActions.includes(action) && !isManager(e,id)) return this.send(id, 'Only event hosts can do that.');
    if(action==='cohost')return this.cohostCard(id,e,arg);
    if(action==='co-entry')return this.cohostEntryCard(id,e,arg);
    if(action==='co-create'){
      if(e.endsAt && Date.parse(e.endsAt)<=Date.now())return this.send(id,'Co-host invitations are unavailable for finished events.');
      await this.clearButtons(id,q.message);
      this.session(id,{step:'cohostLabel',event:e.id});
      return this.prompt(id,'Label for this co-host link? Or tap Skip.');
    }
    if(action==='co-new'){
      await this.clearButtons(id,q.message);
      return this.cohostCard(id,e);
    }
    if(action==='co-remove'){
      const entry=cohostEntries(e).find(item=>item.id===arg),guard=cohostGuard(e,arg);
      if(!guard)return this.cohostCard(id,e);
      return this.send(id,entry.status==='active' ? `Revoke access for ${entry.cohost.name}${entry.cohost.username?' (@'+entry.cohost.username+')':''}?` : `Cancel ${entry.label || 'this unused co-host link'}?`,keyboard([button('Confirm revoke',`co-revoke:${e.id}:${arg}:${guard}`),button('Keep access',`co-entry:${e.id}:${arg}`)]));
    }
    if(action==='co-revoke'){
      await this.clearButtons(id,q.message);
      if(!version || version!==cohostGuard(e,arg))return this.cohostCard(id,e);
      const prior=revokeCohost(e,id,arg);
      if(prior){if(this.db.sessions[prior.id]?.event===e.id)this.session(prior.id);await this.home(prior.id,`Your co-host access to ${e.title} was revoked by the owner.`).catch(()=>{});}
      return this.cohostCard(id,e);
    }
    const required = { g: 'guestList', u: 'uploadMedia', m: 'viewMedia' }[action];
    if(action==='group'){
      const g=e.guests[id];
      if(invitationMode(e)!=='named' || invitationParticipantMode(e,g)==='default' || !this.countEditable(e,id))return this.card(id,e);
      if(version!==String(g.responseVersion || 0))return this.send(id,'This invitation has changed. Open the event to change your number.',keyboard([button('Open event',`v:${e.id}`)]));
      await this.clearButtons(id,q.message);
      this.session(id,{event:e.id,step:'participants',response:{...g},countOnly:true});
      return this.participantPicker(id,e);
    }
    if(action==='count-confirm'){
      const s=this.db.sessions[id];
      if(s?.event!==eid || s.step!=='participantConfirm' || version!==s.countToken || !this.countEditable(e,id) || s.baseVersion!==(e.guests[id]?.responseVersion || 0))return this.card(id,e);
      if(!['yes','change'].includes(arg))return this.participantConfirmation(id,e,s);
      await this.clearButtons(id,q.message);
      if(arg==='change'){s.step='participants';return this.participantPicker(id,e);}
      return this.chooseParticipants(id,e,s,participantCount(e,s.response));
    }
    if(action==='size') {
      const session=this.db.sessions[id];
      if(session?.event!==eid || session.step!=='participants' || version!==session.countToken || !this.countEditable(e,id))return this.card(id,e);
      await this.clearButtons(id,q.message);
      if(arg==='more' || arg==='first')return this.participantPicker(id,e,arg==='more');
      if(!/^(?:[1-9]|10)$/.test(arg))return this.participantPicker(id,e);
      return this.chooseParticipants(id,e,session,Number(arg));
    }
    if (required && !can(e, id, required)) return this.send(id, 'The organiser has not enabled this option for guests.');
    if (action === 'v') { this.session(id);if(this.db.preferences[id]?.hiddenEvents)delete this.db.preferences[id].hiddenEvents[e.id];return this.card(id, e); }
    if (action === 'details') return this.card(id, e, false);
    if(action==='invite-links')return this.personalLinks(id,e,arg);
    if(action==='invite-copy')return invitationCopyCard(this,id,e,arg);
    if(action==='book'){await this.clearButtons(id,q.message);if(e.guests[id]?.status==='yes')return this.card(id,e);return invitationMode(e)==='tickets' ? this.beginAcceptance(id,e,q.from) : this.card(id,e);}
    if (action === 'banner') { this.session(id, { step: 'banner', event: eid }); return this.prompt(id, 'Send a photo for your event banner, or tap Skip.'); }
    if (action === 'address') { if (!canSeeLocation(e, id)) return this.send(id, 'The address is not available yet.'); if(!e.location)return this.send(id,'Location to follow.'); return this.send(id, e.location, keyboard([button('Back to event', `v:${eid}`)]), [{ type: 'code', offset: 0, length: e.location.length }]); }
    if (action === 'status') { if (isManager(e,id) || (!requiresApproval(e) && invitationMode(e)!=='tickets')) return this.card(id, e); if (confirmed(e, e.guests[id])) return this.ticket(id, e); return this.send(id, e.guests[id]?.status === 'yes' ? '⏳ Awaiting organiser approval. The organiser will send your invitation details after approving your response.' : 'You have not submitted an acceptance request.', keyboard([button('Back to event', `v:${eid}`)])); }
    if (action === 'change') { if (invitationMode(e)==='tickets')return this.card(id,e); if (isManager(e,id) || responsesClosed(e)) return this.card(id, e); this.session(id,{event:eid,step:'responseChoice'}); return this.send(id, 'Choose your new response. Your saved response stays unchanged until you finish.', keyboard([button('✅ Accept', `r:${eid}:yes:${e.guests[id]?.responseVersion || 0}`), button('❌ Decline', `r:${eid}:no:${e.guests[id]?.responseVersion || 0}`)], [button('🤔 Tentative', `r:${eid}:maybe:${e.guests[id]?.responseVersion || 0}`), button('⏳ Later', `r:${eid}:later:${e.guests[id]?.responseVersion || 0}`)], [button('Back to event', `v:${eid}`)])); }
    if (action === 'reminder') { if (!upcoming(e)) return this.send(id, 'Reminders need an upcoming event with an exact date and timezone.'); const minutes = e.reminders?.[id]?.minutes; return this.send(id, `Event reminder${minutes ? ': ' + minutes + ' minutes before' : ': off'}`, keyboard(...reminderOptions.filter(n => n > 0).map(n => [button(reminderLabel(n), `remind:${eid}:${n}`)]), [button('Turn off', `remind:${eid}:0`)], [button('Back to event', `v:${eid}`)])); }
    if (action === 'remind') { try { setReminder(e, id, Number(arg)); return this.send(id, Number(arg) ? '🔔 Reminder saved. You’ll receive a Telegram message before the event.' : 'Reminder turned off.', keyboard([button('Back to event', `v:${eid}`)])); } catch (err) { return this.send(id, err.message); } }
    if (action === 'r' && labels[arg]) {
      if(invitationMode(e)==='tickets')return this.card(id,e);
      if(e.guests[id]?.payment?.status==='reported')return this.send(id,'The organiser is reviewing your payment. Ask them to resolve or clear the report before changing your response.');
      if (['paid','processing','refund_pending','refund_failed'].includes(e.guests[id]?.payment?.status)) return this.send(id,'Contact /paysupport to refund your booking before changing your response.');
      if (isManager(e,id)) { this.session(id); return this.card(id, e); }
      await this.clearButtons(id,q.message);
      if(version!==undefined && version!==String(e.guests[id]?.responseVersion || 0))return this.send(id,'This RSVP message is out of date. Open the event in My events for your current response.',keyboard([button('Open event',`v:${e.id}`)]));
      if (responsesClosed(e)) return this.card(id, e);
      if(arg===e.guests[id]?.status && !(this.db.sessions[id]?.step==='responseChoice' && this.db.sessions[id]?.event===eid) && !(arg==='later' && !hasRecordedResponse(e.guests[id])))return arg==='later' ? this.pendingInvitations(id) : this.card(id,e);
      if (arg === 'later') {
        if(e.checkIns?.[e.guests[id]?.ticket]){this.session(id);return this.send(id,'You are already checked in. Contact the organiser to change your invitation.');}
        const previous=e.guests[id],hadResponse=hasRecordedResponse(previous);
        consumeInvitation(e,id,{...e.guests[id],status:'later'},this.db.sessions);
        e.guests[id] = { ...e.guests[id], status: 'later',responseRecorded:true,responseVersion:(e.guests[id]?.responseVersion || 0)+1 }; delete e.guests[id].approval; delete e.guests[id].ticket; this.session(id);
        appendInvitationHistory(e,previous.invitationToken,hadResponse?'changed':'responded',{actorRole:'guest',actorId:id,userId:id,name:previous.name,status:'later',...(hadResponse?{previousStatus:previous.status}:{}),participants:participantCount(e,e.guests[id])});
        return this.pendingInvitations(id);
      }
      if(arg==='yes' && invitationMode(e)==='named')return this.beginAcceptance(id,e,q.from);
      this.session(id, { event: eid, step: arg === 'yes' ? 'name' : 'comment', response: { ...(e.guests[id] || { name: name(q.from), phone: '', answers: [] }), ...(arg === 'yes' ? { answers: [] } : {}), status: arg } });
      if(arg!=='yes' && !asksComments(e))return this.saveResponse(id,e,this.db.sessions[id].response);
      return this.prompt(id, arg === 'yes' ? `${requiresApproval(e) ? 'The organiser will send invitation details and your ticket after approving your response.\n\n' : ''}What name should the organiser see? Enter a custom name, or tap Use Telegram name.` : `Selected: ${labels[arg]}. Add a comment ${permissions(e).guestList ? 'visible in the guest list' : 'for the organiser only'}, or tap Skip to save your response.`);
    }
    if (action === 'g') {
      const active=Object.entries(e.guests).filter(([uid])=>Number(uid)!==e.owner && invitationAvailable(e,Number(uid))).map(([,g])=>g);
      const unopened=Object.entries(e.invitees || {}).filter(([token])=>!active.some(g=>g.invitationToken===token)).map(([token,g])=>({...g,invitationToken:token}));
      const accepted=active.filter(g=>confirmed(e,g));
      const pending=active.filter(g=>g.status==='yes' && requiresApproval(e) && g.approval!=='approved');
      const payment=active.filter(g=>g.status==='yes' && !confirmed(e,g) && !pending.includes(g));
      const groups=[
        ['✅ Accepted',accepted],['❌ Rejected',active.filter(g=>g.status==='no')],
        ['🤔 Tentative',active.filter(g=>g.status==='maybe')],
        ['⏳ Respond later',active.filter(g=>g.status==='later' && hasRecordedResponse(g))],
        ['📭 Not responded',[...active.filter(g=>!hasRecordedResponse(g)),...unopened]],
        ['⏳ Awaiting approval',pending],...(payment.length ? [['⭐ Awaiting payment',payment]] : [])
      ];
      const people=group=>group.reduce((sum,g)=>sum+participantCount(e,g),0);
      let text = `👥 ${e.title}\n${this.updatedAt(e, id)}\n\nTotal people: ${people([...active,...unopened])}\nPeople accepted: ${people(accepted)}\n`;
      for (const [label,group] of groups) {
        const count=people(group);
        text += `\n${label} (${count} ${count===1?'person':'people'})\n`;
        text += group.length ? group.map(g => `• ${g.name}${g.status === 'yes' ? ' (' + participantCount(e, g) + ' people)' : ''}${g.comment ? ' — ' + g.comment : ''}`).join('\n') + '\n' : 'Nobody yet\n';
      }
      return this.long(id, text, keyboard([button('↻ Refresh', `g:${eid}`),button('Back to event', `v:${eid}`)]));
    }
    if (action === 'c') {
      return this.send(id, isManager(e,id) ? 'You’re an event host — no RSVP needed.' : 'Choose an RSVP to add or update your comment.');
    }
    if (action === 'ticket') return this.ticket(id, e, true);
    if (action === 'approve' || action === 'reject') {
      const guestId = Number(arg); const guest = e.guests[guestId];
      await this.clearButtons(id,q.message);
      if (!requiresApproval(e) || !Number.isSafeInteger(guestId) || guestId === e.owner || !guest || guest.status !== 'yes' || guest.approval !== 'pending') return this.send(id, 'There is no pending acceptance request for this guest.');
      if(version!==undefined && version!==String(guest.responseVersion || 0))return this.send(id,'This approval request is out of date. Open Guest responses to review the current request.');
      if (action === 'approve') {
        guest.approval = 'approved'; if(!paidEvent(e))guest.ticket = randomBytes(6).toString('hex').toUpperCase();
        await this.send(guestId, `✅ The organiser approved your response for ${e.title}.`);
        if(paidEvent(e))await this.paymentInfo(guestId,e);else await this.ticket(guestId,e);
        await this.card(guestId,e);
      } else {
        guest.approval = 'rejected'; guest.status = 'no'; delete guest.ticket;
        await this.home(guestId, `Your acceptance request for ${e.title} was not approved by the organiser. Contact them if you have questions.`);
      }
      return this.send(id, `${guest.name}: ${action === 'approve' ? paidEvent(e) ? 'approved — payment requested' : 'approved — invitation ticket sent' : 'request rejected'}.`);
    }
    if (action === 'u') { this.session(id, { event: eid, step: 'upload' }); return this.prompt(id, `Send photos, videos, or files for this event. ${permissions(e).viewMedia ? 'Guests can view the shared collection.' : 'The shared collection is private to the organiser.'} Tap Finish uploads when finished.`); }
    if (action === 'm') {
      if(!this.mediaCan(e,id,'viewMedia'))return this.send(id,'The organiser has not enabled the gallery for guests.');
      if (this.appUrl) return this.mediaCard(id,e);
      const page = Number(arg);
      if (!Number.isSafeInteger(page) || page < 0) return;
      if (page === 0 && this.appUrl && e.media.filter(f => f.type === 'photo').length > 10) await this.send(id, 'There are more than 10 images. The event gallery is an easier way to browse and download them.', keyboard([this.miniButton('🖼 Open event gallery', `?gallery=${eid}`)], [button('Continue in chat', `m:${eid}:1`)]));
      const accessible=visibleMedia(this.db,e,id),media = accessible.slice(page * 5, page * 5 + 5);
      if (!media.length) return this.send(id, 'No shared media on this page yet.', keyboard(...(can(e, id, 'uploadMedia') ? [[button('📎 Add media', `u:${eid}`)]] : []), [button('Back to event', `v:${eid}`)]));
      for (const f of media) {
        const caption=[showsUploaders(e) && f.name?`Shared by ${f.name}`:'Shared media',f.caption].filter(Boolean).join('\n');
        if(['sticker','video_note'].includes(f.type))await this.send(id,caption);
        await this.api(mediaMethods[f.type], { ...mediaPayload(f,id,caption), ...(isManager(e,id) ? { reply_markup: keyboard([button('Remove from event', `remove:${eid}:${f.id}`)]) } : {}) });
      }
      const nav = [];
      if (page > 0) nav.push(button('← Previous', `m:${eid}:${page - 1}`));
      if ((page + 1) * 5 < accessible.length) nav.push(button('Next →', `m:${eid}:${page + 1}`));
      return this.send(id, `Media page ${page + 1}`, keyboard(...(nav.length ? [nav] : []), [button('Back to event', `v:${eid}`)]));
    }
    if (action === 'remove') { const count=e.media.length;e.media = e.media.filter(f => f.id !== arg);if(e.media.length!==count)e.mediaUpdatedAt=new Date().toISOString();return this.send(id, 'Removed from the event collection. Previously sent copies remain in Telegram chats.'); }
    if (action === 'h') {
      const rows=[[button('Guest responses', `a:${eid}`), button('Guest options', `permissions:${eid}`)], [button('Edit title', `edit:${eid}:title`), button('Edit time', `edit:${eid}:when`)], [button('Edit location', `edit:${eid}:location`), button('Edit description', `edit:${eid}:description`)], [button('Edit invite message',`edit:${eid}:inviteMessage`),button('🖼 Edit banner', `banner:${eid}`)]];
      if(invitationMode(e)==='named')rows.push([button('Invitation links',`invite-links:${eid}:0`)]);
      if(e.owner===id)rows.push([button('Co-hosts',`cohost:${eid}`),button('Replace invite link', `rotate:${eid}`)],[button('Cancel event', `x:${eid}`), button('Delete event', `delete:${eid}`)]);
      rows.push([button('↻ Refresh',`h:${eid}`),button('Back to event',`v:${eid}`)]);
      return this.send(id,`${e.title}\nEvent settings\n`+priceText(e,this.db.preferences[id],this.pricing || this.db.preferences._pricing),keyboard(...rows));
    }
    if (action === 'permissions' || action === 'toggle') {
      if(invitationMode(e)==='named'){
        if(e.requireApproval===true)e.hideLocation=true;
        e.requireApproval=false;e.askParticipantCount=false;
        if(['requireApproval','askParticipantCount'].includes(arg))return this.send(id,'Named invitations use per-guest counts and do not need approval.',keyboard([button('Guest options',`permissions:${eid}`)]));
      }
      if(action==='toggle' && arg==='askParticipantCount' && Object.values(e.guests).some(g=>['paid','processing','refund_pending','refund_failed'].includes(g.payment?.status)))return this.send(id,'Refund active payments before changing group attendance settings.');
      e.permissions = permissions(e);
      if (action === 'toggle' && Object.hasOwn(permissionLabels, arg)) e.permissions[arg] = !e.permissions[arg];
      if(action==='toggle' && arg==='oneTimeInvite'){
        try{Object.assign(e,invitationSettings({oneTimeInvite:!oneTimeInvites(e)},e));reconcileInvitationClaims(e,this.db.sessions);}catch(error){return this.send(id,error.message);}
      }
      if (action === 'toggle' && ['requireApproval', 'hideLocation', 'askParticipantCount','askPhone','askComments','qrEnabled'].includes(arg)) e[arg] = arg==='askPhone' ? !asksPhone(e) : arg==='askComments' ? !asksComments(e) : arg==='qrEnabled' ? e.qrEnabled===false : !e[arg];
      if (action === 'toggle' && arg === 'isPublic') {if(invitationMode(e)==='named')return this.send(id,'Named invitations must stay private.');e.isPublic = !e.isPublic;}
      if (action === 'toggle' && arg === 'allowLinkUploads') { e.allowLinkUploads = !e.allowLinkUploads; e.uploadToken = e.allowLinkUploads ? randomBytes(16).toString('hex') : null; }
      return this.send(id, 'Guest options — tap to enable or disable. Changes apply immediately to guests, including old buttons.', keyboard(...this.permissionKeyboard(e, `toggle:${eid}`), ...(this.appUrl ? [[this.miniButton('🗓 Deadline & invitation details', `?event=${eid}`)]] : []), [button('Back to organiser tools', `h:${eid}`)]));
    }
    if (action === 'a') {
      const counts=responseCounts(e),accepted=guests(e).filter(g=>g.status==='yes');
      const rows = guests(e).map(g => `${g.name} — ${g.status === 'yes' && !confirmed(e, g) ? requiresApproval(e) && g.approval==='pending' ? 'Awaiting approval':'Awaiting payment' : labels[g.status]}${g.status==='yes'?' · '+participantCount(e,g)+' people':''}${g.phone?'\nPhone: '+g.phone:''}${(g.answers || []).map(a=>'\n'+a.question+': '+(a.answer || 'Skipped')).join('')}${g.comment?'\n'+g.comment:''}`);
      const unopened=Object.entries(e.invitees || {}).filter(([token])=>!Object.values(e.guests).some(g=>g.invitationToken===token)).map(([,g])=>g.name+' — Not opened');
      await this.long(id, `${e.title}\nAccepted: ${accepted.length} responses · ${accepted.reduce((sum,g)=>sum+participantCount(e,g),0)} people\nConfirmed: ${counts.participants} people · Approval: ${counts.pending} · Payment: ${counts.awaitingPayment}\nMaybe: ${counts.maybe} · Rejected: ${counts.no} · Unanswered: ${counts.later+unopened.length}\n\n${[...rows,...unopened].join('\n\n') || 'No guests yet.'}`, keyboard([button('↻ Refresh', `a:${eid}`),button('Event settings', `h:${eid}`)]));
      if(e.owner===id && ['bank','link'].includes(paymentMethod(e)))for(const [uid,g] of Object.entries(e.guests)){
        if(g.payment?.status==='reported')await this.send(id,g.name+' — payment reported',keyboard([button('Confirm received',`manual-confirm:${e.id}:${uid}`),button('Clear report',`manual-clear:${e.id}:${uid}`)]));
        if(g.payment?.status==='paid')await this.send(id,g.name+' — payment confirmed',keyboard([button('Clear payment record',`manual-clear:${e.id}:${uid}`)]));
      }
      for (const [uid, guest] of Object.entries(e.guests)) if (Number(uid) !== e.owner && guest.status === 'yes' && requiresApproval(e) && guest.approval === 'pending') await this.send(id, `⏳ ${guest.name} — awaiting approval`, keyboard([button('✅ Approve', `approve:${eid}:${uid}:${guest.responseVersion || 0}`), button('❌ Reject', `reject:${eid}:${uid}:${guest.responseVersion || 0}`)]));
      return;
    }
    if (action === 'edit' && ['title', 'when', 'location', 'description','inviteMessage'].includes(arg)) { this.session(id, { event: eid, step: 'edit', field: arg }); return this.prompt(id, `Enter the new ${arg}.`); }
    if (action === 'rotate') {
      if(paidEvent(e))return this.send(id,'Paid event links cannot be rotated while payment records reference them.');
      const newId = randomBytes(8).toString('hex'); delete this.db.events[eid]; e.id = newId; this.db.events[newId] = e;
      for (const s of Object.values(this.db.sessions)) if (s.event === eid) s.event = newId;
      await this.send(id, 'Invite link replaced. The old link no longer works. Existing guests can still open the event with My events.'); return this.card(id, e);
    }
    if (action === 'delete') return this.send(id, 'Permanently delete this event and its saved responses and media references? Accepted and tentative guests will be notified. Previously sent Telegram messages and files remain in their chats.', keyboard([button('Yes, delete event', `delete-confirm:${eid}`), button('Keep event', `v:${eid}`)]));
    if (action === 'delete-confirm') return this.endEvent(id, e, true);
    if (action === 'x') return this.send(id, 'Cancel this event? Accepted and tentative guests will be notified and new responses/uploads will close.', keyboard([button('Yes, cancel event', `z:${eid}`), button('Keep event', `v:${eid}`)]));
    if (action === 'z') {
      await this.endEvent(id, e);
      return this.send(id, 'Delete the cancelled event too, or keep its records?', keyboard([button('Delete event', `delete:${eid}`), button('Keep records', `v:${eid}`)]));
    }
  }
}
