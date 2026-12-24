const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
(async () => {
  const output = process.env.GLOW_QA_DIR || path.join(require('node:os').tmpdir(),'winauto-native-resource-qa');
  await fs.mkdir(output,{recursive:true});
  const probePath = process.env.GLOW_PROBE || path.resolve(__dirname,'../../shell/src-tauri/target/debug/telemetry_probe.exe');
  const worker = spawn(process.env.GLOW_PYTHON || 'python',[path.join(__dirname,'qa_load.py')],{windowsHide:true});
  let phase='starting', probe;
  const workerExit = new Promise(resolve=>worker.on('exit',resolve));
  const workerReady = new Promise((resolve,reject)=>{
    worker.once('error',reject);
    createInterface({input:worker.stdout}).on('line',line=>{ const event=JSON.parse(line);phase=event.phase;if(event.pid)resolve(event.pid); });
  });
  try {
    const pid = await workerReady;
    probe=spawn(probePath,['--samples','19','--interval-ms','500',String(pid)],{windowsHide:true});
    let stderr='';probe.stderr.on('data',data=>stderr+=data);
    const rows=[];
    const complete=new Promise((resolve,reject)=>{probe.once('error',reject);probe.once('exit',code=>code===0?resolve():reject(new Error(stderr || `probe exited ${code}`)));});
    createInterface({input:probe.stdout}).on('line',line=>{
      rows.push({phase,sample:JSON.parse(line)});
      if(rows.length===3)worker.stdin.write('load\n');
      if(rows.length===10)worker.stdin.write('idle\n');
      if(rows.length===15){phase='exiting';worker.stdin.end('exit\n');workerExit.then(()=>phase='exited');}
    });
    await complete;
    await workerExit;
    await fs.writeFile(path.join(output,'native-resources.json'),JSON.stringify(rows,null,2));
    const values=name=>rows.filter(row=>row.phase===name).map(row=>row.sample.processes[0]);
    const idle=values('idle').filter(p=>p.cpu.available);
    const load=values('load').filter(p=>p.cpu.available);
    assert.ok(load.length>=3 && idle.length>=3,'enough samples across phases');
    const maxLoadCpu=Math.max(...load.map(p=>p.cpu.percent));
    const idleCpu=idle.at(-1).cpu.percent;
    assert.ok(maxLoadCpu>idleCpu+.2,'actual CPU usage rises under computation');
    const initialMemory=rows[0].sample.processes[0].memory.workingSetBytes;
    const peakMemory=Math.max(...load.map(p=>p.memory.workingSetBytes));
    assert.ok(peakMemory-initialMemory>100*1024**2,'128 MiB allocation reflected in working set');
    assert.ok(rows.at(-1).sample.processes[0].alive===false,'actual process exit detected');
    const report={passed:true,pid,source:'real Rust process_metrics sampling of disposable Python process',maxLoadCpu,idleCpu,initialMemory,peakMemory,limitations:['No attached native window in this test','GPU load and audio playback not exercised','DOM link validated separately']};
    await fs.writeFile(path.join(output,'native-resources-report.json'),JSON.stringify(report,null,2));
    console.log(JSON.stringify(report));
  } finally {
    // Only terminate children created by this test, never enumerate other processes.
    if(worker.exitCode===null)worker.kill();
    if(probe && probe.exitCode===null)probe.kill();
  }
})().catch(error=>{console.error(error);process.exitCode=1});
