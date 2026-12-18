const {test}=require('node:test');
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'../covenant/static/app.js'),'utf8');
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return{promise,resolve,reject};}
function fixture(){
 const state={me:{},room:{id:'old'},agents:[],rooms:[],page:{hasNewer:false},generation:1,cursor:10},nodes=new Map(),painted=[],requests=[];
 const $=s=>{if(!nodes.has(s))nodes.set(s,{hidden:true,textContent:'',replaceChildren(){painted.length=0;},querySelector(){return null;},querySelectorAll(){return [];},focus(){}});return nodes.get(s);};
 const ctx=vm.createContext({state,$,roomReadCursors:{},pendingScrollActivity:false,FIRST_PAGE:10,OLDER_PAGE:20,api:url=>{const d=deferred();requests.push({url,...d});return d.promise;},
  hideMentions(){},closeRoomMenu(){},clearReplyTarget(){},updateRoom:room=>state.room=room,resetComposer(){},
  appendMessages:messages=>painted.push(...messages.map(m=>m.id)),renderAgents(){},renderRooms(){},history:{replaceState(){}},applyPanelWidths(){},
  scrollBottom(){},markCurrentRoomRead(){},loadOlderNearTop(){},updateScrollBottomButton(){},syncComposer(){},refreshMessageAvatars(){},updateMentions(){},refreshThreads:async()=>{},refreshReceipts:async()=>{},
  clearConversation(){state.room=null;painted.length=0;},refreshRooms:async()=>{}});
 vm.runInContext(source.slice(source.indexOf('async function selectRoom'),source.indexOf('function clearMessageHighlight')),ctx);
 vm.runInContext(source.slice(source.indexOf('function participantSignature'),source.indexOf('async function refresh()')),ctx);
 vm.runInContext(source.slice(source.indexOf('async function goToLatest'),source.indexOf('$("#back-to-bottom").onclick')),ctx);
 vm.runInContext(source.slice(source.indexOf('async function loadNewer'),source.indexOf('$("#load-older").onclick')),ctx);
 return{ctx,state,painted,requests};
}
for(const failure of [false,true]) test(`old-room refresh during selection cannot overwrite the new room (${failure?'404':'success'})`,async()=>{
 const f=fixture();const selection=f.ctx.selectRoom('new');const refresh=f.ctx.refreshCurrent();
 f.requests[0].resolve({id:'new',agents:[{handle:'new_agent'}]});
 f.requests[1].resolve({messages:[{id:20}],next_cursor:20});await selection;
 assert.equal(f.state.room.id,'new');assert.deepEqual(f.painted,[20]);
 if(failure){f.requests[2].reject(Object.assign(new Error('gone'),{status:404}));f.requests[3].resolve({messages:[],next_cursor:10});}
 else{f.requests[2].resolve({id:'old',agents:[{handle:'old_agent'}]});f.requests[3].resolve({messages:[{id:11}],next_cursor:11});}
 await refresh;
 assert.equal(f.state.room.id,'new');assert.equal(f.state.agents[0].handle,'new_agent');assert.deepEqual(f.painted,[20]);assert.equal(f.state.cursor,20);
});
test('current-room refresh still applies its own messages',async()=>{
 const f=fixture(),refresh=f.ctx.refreshCurrent();
 f.requests[0].resolve({id:'old',agents:[]});f.requests[1].resolve({messages:[{id:11}],next_cursor:11});await refresh;
 assert.deepEqual(f.painted,[11]);assert.equal(f.state.cursor,11);
});

test('old unread focus stays bounded through idle polls, scroll and return to latest',async()=>{
 const f=fixture();
 const page=(first,count)=>({messages:Array.from({length:count},(_,i)=>({id:first+i})),next_cursor:first+count-1,has_more:true});
 const room={id:'new',agents:[]};
 const selection=f.ctx.selectRoom('new');
 f.requests[0].resolve(room);f.requests[1].resolve({...page(1,10),focus_id:1,has_older:false});
 await selection;
 for(let i=0;i<15;i++){
   const tick=f.ctx.refreshCurrent();f.requests.at(-1).resolve(room);await tick;
 }
 assert.equal(f.requests.filter(r=>r.url.includes('/messages?')).length,1);
 assert.equal(f.painted.length,10);
 const more=f.ctx.loadNewer();
 assert.match(f.requests.at(-1).url,/after=10&limit=20/);
 f.requests.at(-1).resolve(page(11,20));await more;
 assert.deepEqual(f.painted,Array.from({length:30},(_,i)=>i+1));
 const stale=f.ctx.loadNewer(),late=f.requests.at(-1);
 const tail=f.ctx.goToLatest();
 assert.match(f.requests.at(-1).url,/before=\d+&limit=10$/);
 f.requests.at(-1).resolve(page(1348,10));await tail;
 late.resolve(page(31,20));await stale;
 assert.equal(f.state.cursor,1357);assert.equal(f.painted.length,10);
 assert.equal(f.state.page.hasNewer,false);
 const live=f.ctx.refreshCurrent();
 assert.match(f.requests.at(-1).url,/after=1357&limit=20/);
 f.requests.at(-2).resolve(room);f.requests.at(-1).resolve({...page(1358,1),has_more:false});await live;
 assert.equal(f.painted.at(-1),1358);
});
test('idle live refresh skips message and participant rendering but still updates pending receipts',async()=>{
 const f=fixture(),calls=[];
 for(const fn of ['appendMessages','renderAgents','refreshMessageAvatars','refreshReceipts'])f.ctx[fn]=()=>calls.push(fn);
 const tick=f.ctx.refreshCurrent();
 f.requests[0].resolve({id:'old',agents:[]});f.requests[1].resolve({messages:[],next_cursor:10});await tick;
 assert.deepEqual(calls,['refreshReceipts']);
});
