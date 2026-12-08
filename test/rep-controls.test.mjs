import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../src/store.mjs';
import {Bot} from '../src/bot.mjs';
import {runBulk} from '../src/rep-controls.mjs';

function fixture(){
  const db=new Store(':memory:'), admin='12345', tgId='23456';
  const rep=db.createRep(tgId,'نماینده نمونه',admin),other=db.createRep('34567','دیگر',admin);
  const clients=new Map();
  for(const [email,owner,enable] of [['on',rep,true],['off',rep,false],['other',other,true]]){
    db.claim(email,owner,admin);clients.set(email,{email,enable,id:clients.size+1,subId:'sub-'+email,expiryTime:123456,totalGB:1234});
  }
  const messages=[],writes=[];
  const tg={send:async(chat,text,keys)=>messages.push({chat:String(chat),text,keys}),answer:async()=>{}};
  const panel={details:async email=>structuredClone(clients.get(email)),toggleClient:async(email,expected,verify)=>{
    const c=clients.get(email);assert.equal(c.enable,expected);assert.ok(verify(c));writes.push(email);c.enable=!expected;
  }};
  const bot=new Bot({config:{ownerIds:new Set([admin]),timezone:'Asia/Tehran'},db,panel,tg});
  const click=(id,data)=>bot.callback(id,data,bot.role(id));
  const confirm=()=>messages.at(-1).keys[0][0].callback_data;
  return {db,admin,tgId,rep,other,clients,messages,writes,bot,click,confirm,panel,tg};
}
test('manual payment warning uses live balance and is system-authored; confirmation is one-time',async()=>{
  const x=fixture();try{
    x.db.setDebtAlert(x.rep,1000,x.admin);x.db.adjustment(x.rep,1200,'invoice',x.admin);
    await x.click(x.admin,`a:rep:${x.rep}`);
    for(const op of ['billwarn','bulkoff','bulkon'])assert.ok(x.messages.at(-1).keys.flat().some(b=>b.callback_data===`a:${op}:${x.rep}`));
    await x.click(x.admin,`a:billwarn:${x.rep}`);const token=x.confirm();
    assert.equal(x.messages.filter(m=>m.chat===x.tgId).length,0);
    x.db.adjustment(x.rep,300,'invoice',x.admin);await x.click(x.admin,token);
    const msg=x.messages.find(m=>m.chat===x.tgId);assert.match(msg.text,/۱٬۵۰۰/);assert.match(msg.text,/حد مجاز/);assert.match(msg.text,/۲۴ ساعت/);assert.match(msg.text,/سامانه ربات/);assert.doesNotMatch(msg.text,/پیام مدیر/);
    await assert.rejects(()=>x.click(x.admin,token),/منقضی/);
    assert.equal(x.db.balance(x.rep),1500);
  }finally{x.db.close();}
});
test('no debt warning when balance zero; below threshold does not claim limit reached',async()=>{
  const x=fixture();try{
    await assert.rejects(()=>x.click(x.admin,`a:billwarn:${x.rep}`),/بدهی/);
    x.db.setDebtAlert(x.rep,1000,x.admin);x.db.adjustment(x.rep,500,'invoice',x.admin);
    await x.click(x.admin,`a:billwarn:${x.rep}`);await x.click(x.admin,x.confirm());
    assert.doesNotMatch(x.messages.find(m=>m.chat===x.tgId).text,/به حد مجاز رسیده/);
  }finally{x.db.close();}
});
test('bulk off/on is scoped, protects prior disabled clients, confirms once and blocks bypass',async()=>{
  const x=fixture();try{
    assert.throws(()=>x.click(x.tgId,`a:bulkoff:${x.rep}`),/فقط مدیر/);
    await x.click(x.admin,`a:bulkoff:${x.rep}`);assert.equal(x.writes.length,0);
    const token=x.confirm();await x.click(x.admin,token);
    assert.deepEqual(x.writes,['on']);assert.equal(x.clients.get('on').enable,false);assert.equal(x.clients.get('other').enable,true);assert.equal(x.clients.get('off').enable,false);
    assert.equal(x.db.suspensions(x.rep).length,1);
    await assert.rejects(()=>x.click(x.admin,token),/منقضی/);
    await assert.rejects(()=>x.click(x.tgId,`r:toggle:${x.db.owner('on').rowid}`),/معلق/);
    await assert.rejects(()=>x.bot.performRenewal(x.tgId,x.db.rep(x.rep),{email:'on'}),/معلق/);
    assert.throws(()=>x.db.unclaim('on',x.rep,x.tgId),/معلق/);
    await x.click(x.admin,`a:bulkon:${x.rep}`);await x.click(x.admin,x.confirm());
    assert.deepEqual(x.writes,['on','on']);assert.equal(x.clients.get('on').enable,true);assert.equal(x.clients.get('off').enable,false);assert.equal(x.db.suspensions(x.rep).length,0);
  }finally{x.db.close();}
});
test('bulk reads back uncertain writes and never restores a replaced client',async()=>{
  const x=fixture();try{
    x.panel.toggleClient=async(email)=>{x.clients.get(email).enable=false;throw Error('timeout');};
    const off=await runBulk(x.bot,x.rep,false,x.admin);assert.equal(off.changed,1);assert.equal(off.failed,0);
    x.clients.get('on').subId='replacement';const on=await runBulk(x.bot,x.rep,true,x.admin);
    assert.equal(on.failed,1);assert.equal(x.clients.get('on').enable,false);assert.ok(x.db.suspension('on'));
  }finally{x.db.close();}
});
test('bulk continues on panel error and supports retry without toggling prior disabled accounts',async()=>{
  const x=fixture();try{
    const details=x.panel.details;x.panel.details=async email=>{if(email==='on')throw Error('unavailable');return details(email);};
    const r=await runBulk(x.bot,x.rep,false,x.admin);assert.equal(r.failed,1);assert.equal(r.skipped,1);assert.equal(x.db.suspensions(x.rep).length,0);
    x.panel.details=details;const retry=await runBulk(x.bot,x.rep,false,x.admin);assert.equal(retry.changed,1);
  }finally{x.db.close();}
});
test('manual warning reports Telegram delivery failure rather than success',async()=>{
  const x=fixture();try{
    x.db.adjustment(x.rep,500,'invoice',x.admin);const send=x.tg.send;
    x.tg.send=async(chat,...args)=>{if(String(chat)===x.tgId)throw Error('blocked');return send(chat,...args);};
    await x.click(x.admin,`a:billwarn:${x.rep}`);await x.click(x.admin,x.confirm());
    assert.match(x.messages.at(-1).text,/ناموفق/);assert.equal(x.db.logs().some(l=>l.action==='debt.manual.failed'),true);
  }finally{x.db.close();}
});
