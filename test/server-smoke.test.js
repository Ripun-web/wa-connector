'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const net=require('node:net');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
function freePort(){return new Promise((resolve,reject)=>{const s=net.createServer();s.once('error',reject);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});}
test('HTTP server exposes public health and protects dashboard APIs', {timeout:30000}, async()=>{
 const port=await freePort(),tmp=fs.mkdtempSync(path.join(os.tmpdir(),'rbwa-smoke-'));
 const child=spawn(process.execPath,['server.js'],{env:{...process.env,NODE_ENV:'test',PORT:String(port),HOST:'127.0.0.1',DASHBOARD_PIN:'784180',DATA_DIR:path.join(tmp,'data'),AUTH_DIR:path.join(tmp,'auth'),LOG_LEVEL:'silent'},stdio:['ignore','pipe','pipe']});
 const base='http://127.0.0.1:'+port;let output='';child.stdout.on('data',d=>output+=d.toString());child.stderr.on('data',d=>output+=d.toString());
 try{
  let health=null;
  for(let i=0;i<60;i++){if(child.exitCode!==null)throw new Error('server exited before ready');try{health=await fetch(base+'/api/health');if(health.ok)break;}catch{}await new Promise(r=>setTimeout(r,200));}
  assert.ok(health&&health.ok,'health endpoint should respond; child output: '+output);
  const locked=await fetch(base+'/api/connection');assert.equal(locked.status,401);
  const login=await fetch(base+'/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({pin:'784180'})});
  assert.equal(login.status,200);
  const cookie=(login.headers.get('set-cookie')||'').split(';')[0];assert.ok(cookie.includes('rbwa_dashboard='));
  const open=await fetch(base+'/api/connection',{headers:{cookie}});assert.equal(open.status,200);
 }finally{
  child.kill('SIGTERM');
  await new Promise(resolve=>{if(child.exitCode!==null)return resolve();child.once('exit',resolve);setTimeout(resolve,3000);});
  fs.rmSync(tmp,{recursive:true,force:true});
 }
});
