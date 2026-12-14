'use strict';
const path=require('node:path');
require('dotenv').config({path:path.join(__dirname,'.env')});
const root=process.env.RAILWAY_VOLUME_MOUNT_PATH||((process.env.NODE_ENV==='production')?'/data':path.join(__dirname,'data'));
module.exports=Object.freeze({port:Number(process.env.PORT||3000),host:'0.0.0.0',dataDir:process.env.DATA_DIR||path.join(root,'data'),authDir:process.env.AUTH_DIR||path.join(root,'auth'),defaultCountry:process.env.DEFAULT_COUNTRY||'IN',dashboardPin:String(process.env.DASHBOARD_PIN||'784180'),sendDelayMs:Math.max(1000,Number(process.env.SEND_DELAY_MS||3000)),maxMediaMb:Math.max(1,Number(process.env.MAX_MEDIA_MB||50)),logLevel:process.env.LOG_LEVEL||'info',jsonLimit:process.env.JSON_LIMIT||'2mb'});
