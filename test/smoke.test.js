'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const config=require('../config');
test('Railway server defaults are valid',()=>{assert.equal(config.host,'0.0.0.0');assert.ok(Number.isInteger(config.port));assert.ok(config.dataDir);assert.ok(config.authDir);});
test('bootstrap authentication is configurable',()=>{assert.equal(typeof config.dashboardPin,'string');assert.ok(config.dashboardPin.length>=6);});
test('SQLite schema initializes and exposes required tables',()=>{
 const db=require('../database');
 const names=db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(x=>x.name);
 for(const name of ['contacts','messages','settings','api_logs','otp_metadata','connection_events','activity_logs','statistics']) assert.ok(names.includes(name),name);
 db.close();
});
