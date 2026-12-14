'use strict';
const path=require('node:path'),fs=require('node:fs'),crypto=require('node:crypto');
require('dotenv').config({path:path.join(__dirname,'.env')});
const root=process.env.RAILWAY_VOLUME_MOUNT_PATH||((process.env.NODE_ENV==='production')?'/data':path.join(__dirname,'data'));
const dataDir=process.env.DATA_DIR||path.join(root,'data');
const authDir=process.env.AUTH_DIR||path.join(root,'auth');
fs.mkdirSync(dataDir,{recursive:true,mode:0o700});
function bootstrapPin(){
 if(process.env.DASHBOARD_PIN)return String(process.env.DASHBOARD_PIN);
 if(process.env.NODE_ENV!=='production')return '784180';
 const file=path.join(dataDir,'.dashboard-pin');
 try{const existing=fs.readFileSync(file,'utf8').trim();if(existing.length>=6&&existing.length<=12&&/^[0-9]+$/.test(existing))return existing;}catch{}
 const pin=String(crypto.randomInt(100000,1000000));
 fs.writeFileSync(file,pin,{mode:0o600});
 console.info('[RB Manager] First-run dashboard PIN (save privately): '+pin);
 return pin;
}
module.exports=Object.freeze({port:Number(process.env.PORT||3000),host:'0.0.0.0',dataDir,authDir,defaultCountry:process.env.DEFAULT_COUNTRY||'IN',dashboardPin:bootstrapPin(),sendDelayMs:Math.max(1000,Number(process.env.SEND_DELAY_MS||3000)),maxMediaMb:Math.max(1,Number(process.env.MAX_MEDIA_MB||50)),logLevel:process.env.LOG_LEVEL||'info',jsonLimit:process.env.JSON_LIMIT||'2mb'});
