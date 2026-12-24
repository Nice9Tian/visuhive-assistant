const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
(async () => {
  const code = await fs.readFile(path.join(__dirname,'decision_connector.js'),'utf8');
  const {connectDecisions} = await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
  const listeners = new Map(), requests = [], shown = [], availability = [], errors = [];
  const connection = connectDecisions({
    view:{setRequests:value=>shown.push(value),setAvailable:value=>availability.push(value)},
    call:(cmd,args)=>new Promise((resolve,reject)=>requests.push({cmd,args,resolve,reject})),
    on:(event,callback)=>{listeners.set(event,callback);return()=>listeners.delete(event);},
    onError:error=>errors.push(error.message),
  });
  const snapshot = (epoch,revision,ids=[])=>({epoch,revision,requests:ids.map(requestId=>({requestId}))});
  const flush = ()=>new Promise(resolve=>setImmediate(resolve));
  // Initial HTTP is overtaken by authoritative SSE and must not resurrect r1.
  listeners.get('decision_requests')(snapshot('a',2,[]));
  requests.shift().resolve(snapshot('a',1,['r1']));await connection.ready;
  assert.deepEqual(shown,[[]]);
  listeners.get('decision_requests')(snapshot('a',1,['r1']));assert.deepEqual(shown,[[]]);
  listeners.get('decision_requests')(snapshot('a',3,['r2']));
  const oldHttp=connection.refresh();const old=requests.shift();
  listeners.get('decision_requests')(snapshot('b',0,['new']));
  old.resolve(snapshot('a',99,['old']));await oldHttp;assert.deepEqual(shown.at(-1),[{requestId:'new'}]);
  listeners.get('decision_requests')(snapshot('a',100,['retired']));assert.deepEqual(shown.at(-1),[{requestId:'new'}]);
  // Disconnect disables choices; reconnect obtains the missing resolution.
  listeners.get('api_connection')({connected:false});assert.equal(availability.at(-1),false);
  await assert.rejects(connection.respond({requestId:'new',optionId:'yes'}),/连接已断开/);
  listeners.get('api_connection')({connected:true});requests.shift().resolve(snapshot('b',1,[]));await flush();
  assert.deepEqual(shown.at(-1),[]);assert.equal(availability.at(-1),true);
  // HTTP success with a lost SSE still refreshes the completed decision away.
  listeners.get('decision_requests')(snapshot('b',2,['r3']));
  const response=connection.respond({requestId:'r3',optionId:'yes'});
  const submit=requests.shift();assert.equal(submit.cmd,'decision_respond');assert.deepEqual(submit.args,{request_id:'r3',option_id:'yes'});
  submit.resolve({status:'resolved'});await flush();
  const reconcile=requests.shift();assert.equal(reconcile.cmd,'decision_snapshot');reconcile.resolve(snapshot('b',3,[]));await response;
  assert.deepEqual(shown.at(-1),[]);
  // A delayed previous HTTP epoch cannot replace a newer reconnect snapshot.
  const first=connection.refresh(), early=requests.shift();
  const second=connection.refresh(), late=requests.shift();late.resolve(snapshot('c',0,['restart']));await second;
  early.resolve(snapshot('b',200,['stale']));await first;assert.deepEqual(shown.at(-1),[{requestId:'restart'}]);
  const failing=connection.refresh();requests.shift().reject(Error('offline'));await failing;assert.deepEqual(errors,['offline']);
  const pending=connection.refresh();const afterDispose=requests.shift();connection.dispose();afterDispose.resolve(snapshot('d',0,['disposed']));await pending;
  assert.equal(listeners.size,0);assert.deepEqual(shown.at(-1),[{requestId:'restart'}]);
  console.log('PASS: version ordering, late HTTP, epoch retirement, reconnect, response reconciliation, errors and disposal');
})().catch(error=>{console.error(error);process.exitCode=1;});
