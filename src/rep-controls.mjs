import {createHash} from 'node:crypto';
import {money,html} from './utils.mjs';

export function paymentWarning(rep,balance){
  const reached=rep.debt_alert>0&&balance>=rep.debt_alert;
  return `⚠️ <b>هشدار سیستمی پرداخت صورت‌حساب</b>\n\nنماینده محترم ${html(rep.name)}،\n${reached?'بدهی شما به حد مجاز رسیده یا از آن عبور کرده است.':'صورت‌حساب شما دارای مانده بدهی است.'}\n\nمبلغ بدهی: <b>${money(balance)}</b>${rep.debt_alert>0?'\nسقف بدهی: '+money(rep.debt_alert):''}\n\nلطفاً ظرف ۲۴ ساعت آینده نسبت به تسویه بدهی و ثبت واریزی اقدام فرمایید. در صورت عدم تسویه، امکان غیرفعال‌سازی اشتراک‌های شما وجود دارد.\n\n🤖 این پیام از طرف سامانه ربات ارسال شده است.`;
}

// A hash of stable identifiers, never the credentials themselves, is stored in SQLite.
function fingerprint(c){
  const fields=['id','uuid','subId','password','auth','secret'];
  const values=fields.map(k=>[k,c[k]]).filter(([,v])=>typeof v==='string'&&v.trim()||Number.isSafeInteger(v)&&v>0);
  if(!values.length)throw Error('شناسه پایدار حساب در پنل موجود نیست.');
  return createHash('sha256').update(JSON.stringify([c.email,values])).digest('hex');
}
function verify(c,email,hash){return c?.email===email&&typeof c.enable==='boolean'&&fingerprint(c)===hash;}

// Journal before writing to handle a timeout or process crash after a remote write.
// A restore never touches accounts that were already disabled before the bulk action.
export async function runBulk(bot,repId,enable,actor){
  const {db,panel}=bot;
  const rows=enable?db.suspensions(repId):db.bulkAccounts(repId);
  const result={changed:0,skipped:0,failed:0,errors:[]};
  for(const {email} of rows){
    try{
      if(db.owner(email)?.rep_id!==repId)throw Error('مالکیت حساب تغییر کرده است.');
      if(db.hasPendingAccount(email))throw Error('عملیات مالی معلق دارد.');
      let marker=db.suspension(email);
      const before=await panel.details(email);
      if(before?.email!==email||typeof before.enable!=='boolean')throw Error('وضعیت یا هویت حساب نامعتبر است.');
      if(marker&&(marker.rep_id!==repId||!verify(before,email,marker.fingerprint)))throw Error('شناسه حساب تغییر کرده است؛ نیازمند بررسی دستی.');
      if(before.enable===enable){
        if(enable&&marker)db.clearSuspension(email,repId);
        result.skipped++;continue;
      }
      if(enable&&!marker)throw Error('سابقه تعلیق گروهی موجود نیست.');
      if(!marker){
        db.markSuspension(email,repId,fingerprint(before));
        marker=db.suspension(email);
      }
      const check=c=>verify(c,email,marker.fingerprint);
      // Do not automatically retry uncertain network writes; read back the status.
      try{await panel.toggleClient(email,!enable,check);}catch{}
      const after=await panel.details(email);
      if(!check(after)||after.enable!==enable)throw Error('تغییر وضعیت در پنل تأیید نشد؛ دوباره بررسی کنید.');
      if(enable)db.clearSuspension(email,repId);
      db.log(actor,enable?'client.bulk.enabled':'client.bulk.disabled',email,`rep=${repId}`);
      result.changed++;
    }catch(e){
      result.failed++;
      const reason=String(e?.message||'خطای نامشخص').replace(/https?:\/\/\S+/g,'[link]').slice(0,120);
      if(result.errors.length<10)result.errors.push(`${email}: ${reason}`);
      db.log(actor,'client.bulk.failed',email,`rep=${repId}; target=${enable}; ${reason}`);
    }
  }
  db.log(actor,enable?'rep.bulk.enabled':'rep.bulk.disabled',repId,`changed=${result.changed}; skipped=${result.skipped}; failed=${result.failed}`);
  return result;
}
