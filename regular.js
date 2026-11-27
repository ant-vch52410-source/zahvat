// Карточки постоянных операций быстрого ввода (задача 36.3).
import {cents,isoDay} from './capture.js';

const $ = id => document.getElementById(id);
const repeats={month:'ежемесячно',week:'еженедельно',day:'ежедневно'};
const amountText=n=>(n/100).toLocaleString('ru-RU',{maximumFractionDigits:2})+' ₽';
function action(label, run, cls=''){
  const button=document.createElement('button');
  button.type='button';button.textContent=label;button.className=cls;button.onclick=run;
  return button;
}
function fill(select,values,selected,caption){
  select.replaceChildren(new Option(caption,''),...values.map(value=>new Option(value,value)));
  select.value=values.includes(selected)?selected:'';
}

export class RegularOperations {
  constructor({load,save,options,apply,changed}){
    this.load=load;this.save=save;this.options=options;this.apply=apply;this.changed=changed;this.rows=[];
    this.dialog=$('regularDialog');this.form=$('regularForm');
    this.fields=this.form.elements;
    $('regularClose').onclick=()=>this.dialog.close();
    $('regularAdd').onclick=()=>this.edit();
    $('regularCancel').onclick=()=>this.list();
    $('regularRemove').onclick=async()=>{
      if(!this.removing){this.removing=true;$('regularRemove').textContent='Подтвердить';return;}
      await this.store(this.rows.filter(row=>row.id!==this.current));
    };
    this.fields.mode.onchange=()=>this.choices();
    this.form.onsubmit=event=>{event.preventDefault();this.submit();};
  }
  async restore(){
    const rows=await this.load();
    this.rows=Array.isArray(rows)?rows.filter(row=>row&&['expense','income'].includes(row.mode)
      && typeof row.id==='string' && typeof row.title==='string' && typeof row.article==='string'
      && typeof row.account==='string' && Number.isSafeInteger(row.amount) && row.amount>0):[];
  }
  shortcuts(box,mode){
    const rows=this.rows.filter(row=>row.mode===mode);
    box.hidden=!rows.length;
    box.replaceChildren(...rows.map(row=>{
      const button=action(row.title,()=>this.apply(row));
      button.title=row.title+' · '+amountText(row.amount);
      return button;
    }));
  }
  open(){this.list();this.dialog.showModal();}
  list(){
    this.form.hidden=true;$('regularActions').hidden=$('regularList').hidden=false;
    $('regularList').replaceChildren(...this.rows.map(row=>{
      const button=action(row.title,()=>this.edit(row),'regular-row');
      const detail=document.createElement('small');
      detail.textContent=[amountText(row.amount),repeats[row.period],row.account].filter(Boolean).join(' · ');
      button.append(detail);
      return button;
    }));
    if(!this.rows.length){
      const empty=document.createElement('p');empty.className='hint';empty.textContent='Добавьте операцию для быстрого ввода.';
      $('regularList').append(empty);
    }
  }
  error(message=''){$('regularError').hidden=!message;$('regularError').textContent=message;}
  choices(account=this.fields.account.value,article=this.fields.article.value){
    const options=this.options(this.fields.mode.value);
    fill(this.fields.account,options.accounts,account||options.accounts[0],'Выберите счёт');
    fill(this.fields.article,options.articles,article,'Выберите статью');
  }
  edit(row={}){
    this.current=row.id||null;
    this.removing=false;$('regularRemove').textContent='Удалить';$('regularRemove').hidden=!this.current;
    $('regularActions').hidden=$('regularList').hidden=true;this.form.hidden=false;
    this.fields.title.value=row.title||'';this.fields.mode.value=row.mode||'expense';
    this.fields.amount.value=row.amount?String(row.amount/100).replace('.',','):'';
    this.fields.day.value=row.day||isoDay();this.fields.period.value=row.period||'month';
    this.choices(row.account,row.article);this.error();this.fields.title.focus();
  }
  async submit(){
    if(this.busy)return;
    const {title,mode,amount,account,article,day,period}=this.fields;
    if(!title.value.trim()||!account.value||!article.value){this.error('Заполните название, счёт и статью.');return;}
    try{
      const row={id:this.current||crypto.randomUUID(),title:title.value.trim(),mode:mode.value,
        amount:cents(amount.value.trim()),account:account.value,article:article.value,day:day.value,period:period.value};
      await this.store(this.current?this.rows.map(old=>old.id===this.current?row:old):[...this.rows,row]);
    }catch(error){this.error(error.message);}
  }
  async store(rows){
    if(this.busy)return;
    this.busy=true;
    try{await this.save(rows);this.rows=rows;this.changed();this.list();$('regularAdd').focus();}
    catch(error){this.error(error.message);}
    finally{this.busy=false;}
  }
}
