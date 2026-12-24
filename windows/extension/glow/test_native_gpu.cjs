const {spawn}=require('node:child_process');
const {createInterface}=require('node:readline');
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
(async()=>{
  const output=process.env.GLOW_QA_DIR || path.join(require('node:os').tmpdir(),'winauto-native-resource-qa');
  await fs.mkdir(output,{recursive:true});
  const worker=spawn(process.env.GLOW_PYTHON || 'python',[path.join(__dirname,'qa_gpu.py')],{windowsHide:true});
  let phase='starting',probe,workerError='';worker.stderr.on('data',b=>workerError+=b);
  const exited=new Promise(resolve=>worker.on('exit',resolve));
  try{
    const pid=await new Promise((resolve,reject)=>{
      worker.once('error',reject);worker.once('exit',()=>reject(new Error(workerError || 'GPU target exited before ready')));
      createInterface({input:worker.stdout}).on('line',line=>{const event=JSON.parse(line);phase=event.phase;if(event.pid)resolve(event.pid)});
    });
    probe=spawn(process.env.GLOW_PROBE || path.resolve(__dirname,'../../shell/src-tauri/target/debug/telemetry_probe.exe'),['--samples','21','--interval-ms','500',String(pid)],{windowsHide:true});
    const rows=[];let error='';probe.stderr.on('data',b=>error+=b);
    const complete=new Promise((resolve,reject)=>{probe.once('error',reject);probe.once('exit',code=>code===0?resolve():reject(new Error(error)))});
    const phases={3:'load',12:'idle',17:'exit'};
    createInterface({input:probe.stdout}).on('line',line=>{
      rows.push({phase,sample:JSON.parse(line)});const next=phases[rows.length];
      if(next==='exit'){phase='exiting';worker.stdin.end('exit\n');exited.then(()=>phase='exited')}
      else if(next)worker.stdin.write(next+'\n');
    });
    await complete;await exited;
    await fs.writeFile(path.join(output,'native-gpu.json'),JSON.stringify(rows,null,2));
    const load=rows.filter(r=>r.phase==='load').map(r=>r.sample.processes[0].gpu).filter(g=>g.available);
    const idle=rows.filter(r=>r.phase==='idle').map(r=>r.sample.processes[0].gpu).filter(g=>g.available);
    assert.ok(load.length>=3 && idle.length>=3,'enough available GPU samples');
    const peak=Math.max(...load.map(g=>g.percent)),rest=idle.at(-1).percent;
    assert.ok(peak>rest+.2,'active GPU rendering increases per-PID usage');
    assert.equal(rows.at(-1).sample.processes[0].alive,false);
    const report={passed:true,pid,peakGpu:peak,idleGpu:rest,source:'actual accelerated pygame renderer + Rust PDH PID sampler',limitations:['Test window is standalone, not attached to WinAuto','No native-window-to-DOM end-to-end claim']};
    await fs.writeFile(path.join(output,'native-gpu-report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
  }finally{if(worker.exitCode===null)worker.kill();if(probe && probe.exitCode===null)probe.kill()}
})().catch(e=>{console.error(e);process.exitCode=1});
