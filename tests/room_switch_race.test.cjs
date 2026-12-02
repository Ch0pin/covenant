const {test}=require('node:test');
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'../covenant/static/app.js'),'utf8');
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return{promise,resolve,reject};}
function fixture(){
 const state={me:{},room:{id:'old'},agents:[],generation:1,cursor:10},nodes=new Map(),painted=[],requests=[];
 const $=s=>{if(!nodes.has(s))nodes.set(s,{hidden:true,textContent:'',replaceChildren(){painted.length=0;},querySelector(){return null;}});return nodes.get(s);};
 const ctx=vm.createContext({state,$,roomReadCursors:{},FIRST_PAGE:10,api:url=>{const d=deferred();requests.push({url,...d});return d.promise;},
  hideMentions(){},closeRoomMenu(){},clearReplyTarget(){},updateRoom:room=>state.room=room,resetComposer(){},
  appendMessages:messages=>painted.push(...messages.map(m=>m.id)),renderAgents(){},renderRooms(){},history:{replaceState(){}},applyPanelWidths(){},
  scrollBottom(){},markCurrentRoomRead(){},loadOlderNearTop(){},refreshMessageAvatars(){},updateMentions(){},refreshThreads:async()=>{},refreshReceipts:async()=>{},
  clearConversation(){state.room=null;painted.length=0;},refreshRooms:async()=>{}});
 vm.runInContext(source.slice(source.indexOf('async function selectRoom'),source.indexOf('function clearMessageHighlight')),ctx);
 vm.runInContext(source.slice(source.indexOf('async function refreshCurrent'),source.indexOf('async function refresh()')),ctx);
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
