const {spawn}=require('node:child_process');
const {createInterface}=require('node:readline');
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
(async()=>{
  const output=process.env.GLOW_QA_DIR || path.join(require('node:os').tmpdir(),'winauto-native-resource-qa');
  await fs.mkdir(output,{recursive:true});
  const worker=spawn(process.env.GLOW_PYTHON || 'python',[path.join(__dirname,'qa_audio.py')],{windowsHide:true});
  let phase='starting',probe,workerError='';
  worker.stderr.on('data',b=>workerError+=b);
  const exited=new Promise(resolve=>worker.on('exit',resolve));
  try {
    const pid=await new Promise((resolve,reject)=>{
      worker.once('error',reject);worker.once('exit',()=>reject(new Error(workerError || 'audio target exited before ready')));
      createInterface({input:worker.stdout}).on('line',line=>{const event=JSON.parse(line);phase=event.phase;if(event.pid)resolve(event.pid)});
    });
    probe=spawn(process.env.GLOW_PROBE || path.resolve(__dirname,'../../shell/src-tauri/target/debug/telemetry_probe.exe'),['--samples','31','--interval-ms','500',String(pid)],{windowsHide:true});
    const rows=[];let error='';probe.stderr.on('data',b=>error+=b);
    const complete=new Promise((resolve,reject)=>{probe.once('error',reject);probe.once('exit',code=>code===0?resolve():reject(new Error(error)))});
    const phases={3:'play',8:'pause',12:'resume',17:'mute',22:'stop',27:'exit'};
    createInterface({input:probe.stdout}).on('line',line=>{
      rows.push({phase,sample:JSON.parse(line)});
      const next=phases[rows.length];
      if(next==='exit'){phase='exiting';worker.stdin.end('exit\n');exited.then(()=>phase='exited')}
      else if(next)worker.stdin.write(next+'\n');
    });
    await complete;await exited;
    await fs.writeFile(path.join(output,'native-audio.json'),JSON.stringify(rows,null,2));
    const audioAt=phase=>rows.filter(r=>r.phase===phase).map(r=>r.sample.processes[0].audio);
    for(const phase of ['play','resume'])assert.ok(audioAt(phase).some(a=>a.available && a.playing===true),`${phase} produces real audio peak`);
    for(const phase of ['pause','mute','stop']){const tail=audioAt(phase).slice(-2);assert.equal(tail.length,2);assert.ok(tail.every(a=>a.available && a.playing===false),`${phase} ends sound output after settling`)}
    assert.equal(rows.at(-1).sample.processes[0].alive,false);
    const report={passed:true,pid,source:'real pygame target + Rust Core Audio PID sampler',peak:Math.max(...rows.flatMap(r=>[r.sample.processes[0].audio.peak || 0])),phases:['play','pause','resume','channel mute','stop','process exit'],limitations:['Channel mute only; system volume untouched','No attached native window','Visual presentation tested separately']};
    await fs.writeFile(path.join(output,'native-audio-report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
  } finally {if(worker.exitCode===null)worker.kill();if(probe && probe.exitCode===null)probe.kill()}
})().catch(error=>{console.error(error);process.exitCode=1});
