import { INITIAL_DATA, APP_META, TEACHER_ALIASES } from './data.js';
import * as db from './database.js';
import * as cloud from './supabase-sync.js';

const $ = (s,r=document)=>r.querySelector(s);
const $$ = (s,r=document)=>[...r.querySelectorAll(s)];
const esc = v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[c]));
const todayISO=()=>{const d=new Date();d.setMinutes(d.getMinutes()-d.getTimezoneOffset());return d.toISOString().slice(0,10)};
const deviceNow=()=>new Date();
const deviceClock=()=>{const d=deviceNow();return {date:todayISO(),time:d.toTimeString().slice(0,5),timestamp:d.getTime()};};
const deviceTime=()=>deviceNow().toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'});
const timeToMinutes=v=>{if(!v)return 9999;const m=String(v).match(/^(\d{1,2}):(\d{2})/);return m?Number(m[1])*60+Number(m[2]):9999};
const rondaTiming=x=>{const clock=deviceClock();const date=String(x.date||'');if(date<clock.date)return {key:'overdue',label:'ATRASADA',className:'overdue'};if(date>clock.date)return {key:'future',label:'PRÓXIMA',className:'upcoming'};const now=timeToMinutes(clock.time),start=timeToMinutes(x.start);if(start===9999)return {key:'unknown',label:'SEM HORÁRIO',className:'unknown'};if(now<start)return {key:'future',label:'PRÓXIMA',className:'upcoming'};if(now<start+10)return {key:'live',label:'NO HORÁRIO',className:'active'};return {key:'overdue',label:'ATRASADA',className:'overdue'};};
const fmtDate=v=>v?new Date(v+'T00:00:00').toLocaleDateString('pt-BR'): '—';
const statusClass=s=>{s=(s||'').toLowerCase();if(s.includes('presente'))return'present';if(s.includes('substit'))return'substitute';if(s.includes('atras'))return'late';if(s.includes('falta')||s.includes('ausente')||s.includes('localizado'))return'absent';if(s.includes('just'))return'justified';if(s.includes('unific')||s.includes('cancel')||s.includes('outro'))return'other';return'pending'};
const unique=a=>[...new Set(a.filter(Boolean))].sort((a,b)=>String(a).localeCompare(String(b),'pt-BR'));
const state={view:'dashboard',schedule:[],inspections:[],rounds:[],settings:{},date:todayISO(),search:'',status:'',historyMonth:todayISO().slice(0,7),historyStatus:'',historySearch:'',selectedTeacher:'',skippedRounds:loadSkippedRounds()};
const titles={dashboard:'Início',ronda:'Rondas',escala:'Escala',historico:'Histórico',professores:'Professores',ficha:'Ficha do docente',salas:'Salas',relatorios:'Relatórios',config:'Configurações'};

window.addEventListener('error',e=>console.error('Fiscaliza Docente:',e.error||e.message));

document.addEventListener('DOMContentLoaded',async()=>{
  try{
    bindNavigation();
    // A atualização das fichas não é uma migração de dados. Nunca reescreve
    // rondas/inspeções existentes nem dispara as antigas limpezas destrutivas.
    const [existingSchedule,existingInspections,existingSettings]=await Promise.all([
      db.getAll('schedule'),db.getAll('inspections'),db.getAll('settings')
    ]);
    const isNewDatabase=!existingSchedule.length&&!existingInspections.length&&!existingSettings.length;
    if(isNewDatabase){
      await db.bulkPut('schedule', INITIAL_DATA.schedule.map(x=>({...x,roomChecks:normalizeRoomChecks(x)})));
      for(const item of INITIAL_DATA.inspections){const copy={...item,source:item.source||'Planilha de Controle Docente',imported:true};delete copy.id;await db.add('inspections',copy);}
      await db.seedIfEmpty(INITIAL_DATA);
      await migrateLegacyRoomChecks();
      await splitThreeRoomLessonRecords();
      await db.put('settings',{key:'workbookRebuildV6131',done:true,at:new Date().toISOString(),scheduleCount:INITIAL_DATA.schedule.length,inspectionCount:INITIAL_DATA.inspections.length,preservedExistingData:false});
    }
    // Mantém a geração normal de aulas recorrentes e novas verificações de sala.
    await ensureWeeklyOccurrences(todayISO());
    await reload();
    await ensureUnregisteredRooms(state.date);
    await reload();
    render();
  }catch(err){console.error(err);showError(err.message||'Falha ao iniciar o aplicativo.');}
});

function bindNavigation(){
  document.addEventListener('click',e=>{
    const v=e.target.closest('[data-view]');
    if(v){e.preventDefault();navigate(v.dataset.view);return;}
    const concludeReturn=e.target.closest('[data-conclude-followup]');
    if(concludeReturn){e.preventDefault();concludeFollowUp(concludeReturn.dataset.concludeFollowup, concludeReturn.dataset.room);return;}
    const inspect=e.target.closest('[data-inspect]');
    if(inspect){e.preventDefault();openInspection(inspect.dataset.inspect, inspect.dataset.inspectMode||'normal', inspect.dataset.inspectRoom||'');return;}
    const next=e.target.closest('[data-next-ronda]');
    if(next){e.preventDefault();const item=nextRonda();if(item){state.date=item.date;state.view='ronda';render();window.scrollTo({top:0,behavior:'smooth'});}return;}
    const skip=e.target.closest('[data-skip-ronda]');
    if(skip){e.preventDefault();const item=skipCurrentRound();if(item){state.date=item.date;state.view='ronda';render();toast('Ronda pulada sem registrar ocorrência. Próxima ronda carregada.');}else{render();toast('Não há outra ronda pendente.');}return;}
    const clearSkip=e.target.closest('[data-clear-skips]');
    if(clearSkip){e.preventDefault();clearSkippedForDate(state.date);render();toast('Rondas puladas foram reabertas.');return;}
    const restoreSkip=e.target.closest('[data-restore-skip]');
    if(restoreSkip){e.preventDefault();restoreSkippedRound(restoreSkip.dataset.restoreSkip);render();toast('Ronda devolvida à fila.');return;}
    const newClass=e.target.closest('[data-new-class]');
    if(newClass){e.preventDefault();openNewClass();return;}
    const teacher=e.target.closest('[data-teacher]');
    if(teacher){e.preventDefault();state.selectedTeacher=teacher.dataset.teacher;state.view='ficha';render();window.scrollTo({top:0,behavior:'smooth'});return;}
    const back=e.target.closest('[data-back-professores]');
    if(back){e.preventDefault();state.selectedTeacher='';state.view='professores';render();return;}
    const go=e.target.closest('[data-go]');
    if(go){e.preventDefault();navigate(go.dataset.go);return;}
  });
  document.addEventListener('change',e=>{if(e.target.matches('[data-dashboard-date]')){const value=e.target.value;if(value){state.date=value;render();}}});
  $('#menuBtn').addEventListener('click',()=>{$('#sidebar').classList.add('open');$('#backdrop').classList.add('show')});
  $('#backdrop').addEventListener('click',closeMenu);
  $('#moreBtn').addEventListener('click',()=>{$('#sidebar').classList.add('open');$('#backdrop').classList.add('show')});
  $('#closeDialog').addEventListener('click',closeDialog);$('#cancelDialog').addEventListener('click',closeDialog);const concludeDialog=$('#concludeFollowupDialog');if(concludeDialog)concludeDialog.addEventListener('click',async()=>{const sid=concludeDialog.dataset.scheduleId,room=concludeDialog.dataset.room;closeDialog();await concludeFollowUp(sid,room);});
  $('#inspectionForm').addEventListener('submit',saveInspection);$('#addPresentTeacher').addEventListener('click',()=>{const wrap=$('#extraTeachers');const row=document.createElement('div');row.className='extra-teacher-row';row.style.cssText='display:flex;gap:6px;align-items:end;margin-top:6px';const label=document.createElement('label');label.style.flex='1';label.textContent='Outro professor presente';const input=document.createElement('input');input.className='control fTeacherEntry';input.setAttribute('list','teacherList');input.setAttribute('autocomplete','off');input.placeholder='Nome do professor';label.appendChild(input);const remove=document.createElement('button');remove.type='button';remove.className='btn ghost small danger';remove.textContent='Remover';remove.addEventListener('click',()=>row.remove());row.append(label,remove);wrap.appendChild(row);input.focus();});$('#newClassForm').addEventListener('submit',saveNewClass);$('#closeClassDialog').addEventListener('click',closeNewClass);$('#cancelClassDialog').addEventListener('click',closeNewClass);
}
function closeMenu(){$('#sidebar').classList.remove('open');$('#backdrop').classList.remove('show')}
function navigate(view){if(!titles[view])view='dashboard';state.view=view;closeMenu();$$('.nav-btn').forEach(b=>b.classList.toggle('active',b.dataset.view===view));$$('.bottom-nav [data-view]').forEach(b=>b.classList.toggle('active',b.dataset.view===view));render();window.scrollTo({top:0,behavior:'smooth'})}
async function reload(){state.schedule=await db.getAll('schedule');state.inspections=await db.getAll('inspections');state.settings=await db.get('settings','app')||{};state.rounds=loadRounds();populateTeachers()}
const REQUIRED_ROOMS=['103','109','201','301','305','401','302','402','405','408','507','510','503','502','Auditório'];
const roomShift=x=>{const start=timeToMinutes(x.start);const period=normRoomForMatch(x.period||'');if(period.includes('manha')||period.includes('matut'))return 'manha';if(period.includes('tarde')||period.includes('vespert'))return 'tarde';if(start!==9999)return start<12*60?'manha':'tarde';return '';};
async function ensureUnregisteredRooms(date){
 if(!date)return;const existing=await db.getAll('schedule');const dayRows=existing.filter(x=>String(x.date||'')===String(date));const writes=[];
 // Hoje à tarde, criar somente conferências da tarde. Em datas futuras, manter os dois turnos.
 const shifts=(date===todayISO()&&timeToMinutes(deviceTime())>=12*60)?['tarde']:['manha','tarde'];
 for(const room of REQUIRED_ROOMS){const key=normRoomForMatch(room);for(const shift of shifts){
   const actualExists=dayRows.some(x=>!x.unregisteredRoom&&splitRooms(x.room).some(r=>normRoomForMatch(r)===key)&&roomShift(x)===shift);
   const placeholderExists=dayRows.some(x=>x.unregisteredRoom&&normRoomForMatch(x.room)===key&&roomShift(x)===shift);
   if(actualExists||placeholderExists)continue;
   writes.push({id:crypto.randomUUID(),date,day:new Date(date+'T00:00:00').toLocaleDateString('pt-BR',{weekday:'long'}),start:shift==='manha'?'08:00':'13:00',end:shift==='manha'?'11:59':'17:00',period:shift==='manha'?'Manhã — Verificação de sala':'Tarde — Verificação de sala',room,scheduledTeacher:'',subject:'Sem aula registrada — verificar se há aula',status:null,recordStatus:'Pendente',unregisteredRoom:true,roomShift:shift,roomChecks:[emptyRoomCheck(room)],createdAt:new Date().toISOString(),source:'Salas para conferência'});
 }}if(writes.length)await db.bulkPut('schedule',writes)
}
async function splitThreeRoomLessonRecords(){
 const marker=await db.get('settings','split103402405V1');if(marker?.done)return;
 const all=await db.getAll('schedule');const inspections=await db.getAll('inspections');
 for(const x of all){if(x.unregisteredRoom)continue;const rooms=splitRooms(x.room);const roomNums=rooms.map(r=>(String(r).match(/(103|402|405)\s*$/)||[])[1]).filter(Boolean);if(roomNums.length!==3||new Set(roomNums).size!==3||!['103','402','405'].every(n=>roomNums.includes(n)))continue;
   const checks=roomProgress(x).checks;const created=[];
   for(const num of ['103','402','405']){const check=checks.find(c=>(String(c.room).match(/(103|402|405)\s*$/)||[])[1]===num);const room=check?.room||rooms.find(r=>String(r).endsWith(num));if(!room)continue;const suffix=num;created.push({...x,id:`${x.id}-SALA-${suffix}`,room,roomChecks:[{...(check||emptyRoomCheck(room)),room}],status:check?.done?(check.status||null):null,recordStatus:check?.done?'Fiscalizado':'Pendente',presentTeacher:check?.presentTeacher||'',presentRoom:check?.presentRoom||room,checkedTime:check?.checkedTime||'',realStart:check?.realStart||'',realEnd:check?.realEnd||'',notes:check?.notes||'',followUpPending:!!check?.followUpPending,splitFromMultiRoom:true,splitRoomNumber:num});}
   if(created.length!==3)continue;
   await db.bulkPut('schedule',created);
   for(const i of inspections.filter(i=>String(i.scheduleId)===String(x.id))){const n=(String(i.plannedRoom||i.presentRoom||'').match(/(103|402|405)\s*$/)||[])[1];if(!n)continue;const dest=created.find(r=>r.splitRoomNumber===n);if(!dest)continue;const copy={...i,id:crypto.randomUUID(),scheduleId:dest.id};await db.put('inspections',copy);await db.remove('inspections',i.id);}
   await db.remove('schedule',x.id);
 }
 await db.put('settings',{key:'split103402405V1',done:true,at:new Date().toISOString()});
}
async function migrateLegacyRoomChecks(){const inspections=await db.getAll('inspections');const schedules=await db.getAll('schedule');for(const x of schedules){let checks=normalizeRoomChecks(x);const rel=inspections.filter(i=>String(i.scheduleId||'')===String(x.id));for(const c of checks){const hit=rel.find(i=>splitRooms(i.plannedRoom||i.presentRoom||'').some(r=>normRoomForMatch(r)===normRoomForMatch(c.room)));if(hit){c.done=true;c.status=hit.status||c.status;c.presentTeacher=hit.presentTeacher||c.presentTeacher;c.presentRoom=hit.presentRoom||c.presentRoom||c.room;c.checkedTime=hit.checkedTime||c.checkedTime;c.realStart=(hit.realTime||'').split('/')[0]||c.realStart;c.realEnd=(hit.realTime||'').split('/')[1]||c.realEnd;c.notes=hit.notes||c.notes;c.followUpPending=!!hit.followUpPending;c.initialStatus=hit.initialStatus||c.initialStatus;c.initialCheckedTime=hit.initialCheckedTime||c.initialCheckedTime;c.initialNotes=hit.initialNotes||c.initialNotes;c.followUpCheckedTime=hit.followUpCheckedTime||c.followUpCheckedTime;c.followUpTeacher=hit.followUpTeacher||c.followUpTeacher;c.followUpNotes=hit.followUpNotes||c.followUpNotes;}}const complete=checks.every(c=>c.done);const next={...x,roomChecks:checks,recordStatus:complete?'Fiscalizado':'Pendente',status:complete?(checks.map(c=>c.status).filter(Boolean).length?(new Set(checks.map(c=>c.status).filter(Boolean)).size===1?checks.find(c=>c.status)?.status:'Fiscalização concluída'):null):null,followUpPending:checks.some(c=>c.followUpPending)};await db.put('schedule',next)}}
function normRoomForMatch(v){return String(v||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[–—−]/g,'-').replace(/\s+/g,' ').trim().toLowerCase();}
async function cleanupDuplicateData(){
  const norm=v=>String(v??'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim().toLowerCase().replace(/[–—−]/g,'-').replace(/\s+/g,' ');
  const roomKey=v=>splitRooms(v).map(norm).sort().join(' + ');
  const subjectKey=v=>String(v??'').split(/\n+/).map(norm).filter(Boolean).sort().join(' / ');
  const deletedRec=await db.get('settings','deletedScheduleIds')||{key:'deletedScheduleIds',ids:[]};
  const deleted=new Set((deletedRec.ids||[]).map(String)); const schedules=await db.getAll('schedule'); const inspections=await db.getAll('inspections');
  const key=x=>[norm(x.date),norm(x.start),norm(x.end),roomKey(x.room)].join('|');
  const groups=new Map(); for(const x of schedules){if(deleted.has(String(x.id)))continue;const k=key(x);if(!groups.has(k))groups.set(k,[]);groups.get(k).push(x);}
  const removed=[];
  for(const group of groups.values()){
    if(group.length<2)continue;
    const score=x=>{const c=Array.isArray(x.roomChecks)?x.roomChecks:[];return c.filter(v=>v.done).length*10+(x.status?4:0)+(x.recordStatus==='Fiscalizado'?3:0)+(x.followUpPending?2:0)+(x.notes?1:0)};
    group.sort((a,b)=>score(b)-score(a)||String(a.id).localeCompare(String(b.id))); const keep=group[0]; let merged=normalizeRoomChecks(keep); const mergedTeachers=unique(group.flatMap(g=>String(g.scheduledTeacher||'').split(/\s*\/\s*|\s*;\s*|\s*\|\s*|\s*\n\s*/).map(canonicalTeacher).filter(Boolean)));
    for(const drop of group.slice(1)){
      const dc=normalizeRoomChecks(drop); for(const d of dc){const idx=merged.findIndex(c=>norm(c.room)===norm(d.room));if(idx>=0&&d.done&&!merged[idx].done)merged[idx]={...merged[idx],...d,room:merged[idx].room};}
      const rel=inspections.filter(i=>String(i.scheduleId)===String(drop.id));
      for(const i of rel){const rk=roomKey(i.presentRoom||i.plannedRoom);const duplicate=inspections.find(j=>String(j.scheduleId)===String(keep.id)&&roomKey(j.presentRoom||j.plannedRoom)===rk&&norm(j.status)===norm(i.status)&&norm(j.checkedTime)===norm(i.checkedTime)&&norm(j.notes)===norm(i.notes));if(!duplicate)await db.put('inspections',{...i,scheduleId:keep.id});if(i.id!=null)await db.remove('inspections',i.id);}
      await db.remove('schedule',drop.id); removed.push(drop.id);
    }
    const mergedSubjects=unique(group.flatMap(g=>String(g.subject||'').split(/\n+/).map(v=>v.trim()).filter(Boolean))); const mergedPeriods=unique(group.flatMap(g=>String(g.period||'').split(/\s*\/\s*/).map(v=>v.trim()).filter(Boolean))); const complete=merged.length>0&&merged.every(c=>c.done); await db.put('schedule',{...keep,scheduledTeacher:mergedTeachers.join(' / '),subject:mergedSubjects.join('\n'),period:mergedPeriods.join(' / '),roomChecks:merged,recordStatus:complete?'Fiscalizado':'Pendente',status:complete?roomStatusSummary({...keep,roomChecks:merged}):null,followUpPending:merged.some(c=>c.followUpPending)});
  }
  const current=await db.getAll('inspections'); const seen=new Map();
  for(const i of current){const k=[norm(i.date),norm(i.scheduledTeacher||i.assignedName),norm(i.presentTeacher),roomKey(i.presentRoom||i.plannedRoom),norm(i.status),norm(i.checkedTime),norm(i.realTime),norm(i.notes),norm(i.followUpCheckedTime),norm(i.followUpTeacher),norm(i.followUpNotes)].join('|');if(!seen.has(k)){seen.set(k,i);continue;}const old=seen.get(k);const keep=String(i.updatedAt||i.createdAt||'')>String(old.updatedAt||old.createdAt||'')?i:old;const drop=keep===i?old:i;seen.set(k,keep);if(drop.id!=null)await db.remove('inspections',drop.id);}
  if(removed.length)await db.put('settings',{key:'deletedScheduleIds',ids:[...new Set([...deleted,...removed])]}); await db.put('settings',{key:'duplicateCleanupVersion',version:10,ranAt:new Date().toISOString(),removedSchedules:removed.length});
}
async function deleteRound(id){
  const x=state.schedule.find(r=>String(r.id)===String(id)); if(!x){toast('Ronda não encontrada.','error');return;}
  const label=`${fmtDate(x.date)} • ${x.start||'--:--'} • ${x.room||'sala não definida'} • ${x.scheduledTeacher||'professor não informado'}`;
  if(!confirm(`Excluir definitivamente esta ronda?\n\n${label}\n\nA ronda e seus registros de fiscalização serão removidos e ela não voltará pela sincronização.`))return;
  const rec=await db.get('settings','deletedScheduleIds')||{key:'deletedScheduleIds',ids:[]}; const ids=new Set((rec.ids||[]).map(String));ids.add(String(x.id)); const related=await db.getAll('inspections');
  for(const i of related.filter(i=>String(i.scheduleId)===String(x.id)))if(i.id!=null)await db.remove('inspections',i.id); await db.remove('schedule',x.id); await db.put('settings',{key:'deletedScheduleIds',ids:[...ids]}); state.skippedRounds=state.skippedRounds.filter(k=>k!==roundKey(x));saveSkippedRounds();await reload();render();toast('Ronda excluída.');
}

// Identidade de docente independente da grafia; nenhuma alteração no histórico.
function normalizedTeacherName(value){return String(value??'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLocaleLowerCase('pt-BR').replace(/\./g,'').replace(/[\s\u200B-\u200D\uFEFF]+/g,' ').trim();}
const extraTeacherAliases={
  'Ana Clara V. Lima Cesar':'Ana Clara Lima Vianna Cesar',
  'Carlindo De S. M. e S. FIlho':'Carlindo de Souza Machado e Silva Filho',
  'Carlindo De Souza M e S. Filho':'Carlindo de Souza Machado e Silva Filho',
  'Ethel Barbosa R. De Souza':'Ethel Barbosa Raunheitti de Souza',
  'Marcos Vinicius Lemos':'Marcos Vinicius Vieira Lemos',
  'Maria Angélica B. Svaiter':'Maria Angelica Barcellos Svaiter',
  'Marina Santiago De M. Souza':'Marina Santiago de Mello Souza',
  'Tereza Cristina M. Pinto':'Teresa Cristina Mendes Pinto'
};
const teacherDisplayNames=new Map();
for(const name of INITIAL_DATA.teachers||[]){const key=normalizedTeacherName(name);if(key&&!teacherDisplayNames.has(key))teacherDisplayNames.set(key,name);}
const teacherAliasKeys=new Map();
for(const [alias,target] of Object.entries({...TEACHER_ALIASES,...extraTeacherAliases})){
  const key=normalizedTeacherName(alias), dest=normalizedTeacherName(target);
  teacherAliasKeys.set(key,dest);
  if(!teacherDisplayNames.has(dest))teacherDisplayNames.set(dest,target);
}
function teacherIdentity(name){let key=normalizedTeacherName(name);const visited=new Set();while(teacherAliasKeys.has(key)&&!visited.has(key)){visited.add(key);const next=teacherAliasKeys.get(key);if(next===key)break;key=next;}return key;}
function canonicalTeacher(name){if(!name)return name;return teacherDisplayNames.get(teacherIdentity(name))||String(name).trim().replace(/\s+/g,' ');}
function splitTeacherNames(value){const names=new Map();for(const raw of String(value||'').split(/\s*[/;|,\n]\s*/)){const key=teacherIdentity(raw);if(key&&!names.has(key))names.set(key,canonicalTeacher(raw));}return [...names.values()];}
function uniqueTeacherNames(names){const byKey=new Map();for(const value of names)for(const name of splitTeacherNames(value)){const key=teacherIdentity(name);if(!byKey.has(key))byKey.set(key,name);}return unique([...byKey.values()]);}
async function syncInspectionTeacherNames(){const inspections=await db.getAll('inspections');const writes=[];for(const old of inspections){const next={...old};const a=canonicalTeacher(old.scheduledTeacher);const b=canonicalTeacher(old.presentTeacher);const c=canonicalTeacher(old.assignedName);if(a!==old.scheduledTeacher||b!==old.presentTeacher||c!==old.assignedName){if(old.scheduledTeacher!=null)next.scheduledTeacher=a;if(old.presentTeacher!=null)next.presentTeacher=b;if(old.assignedName!=null)next.assignedName=c;writes.push(next);}}if(writes.length)await db.bulkPut('inspections',writes)}
function splitRooms(room){const raw=String(room||'').split(/\s+e\s+/i).map(v=>v.trim()).filter(Boolean);if(raw.length<=1)return raw.length?raw:['Sala não definida'];const first=raw[0];const m=first.match(/^(.*?)(\d+[A-Za-z]?)$/);const prefix=m?m[1]:'';return raw.map((part,i)=>i===0?part:(/^\d/.test(part)&&prefix?prefix+part:part));}
function emptyRoomCheck(room){return {room,done:false,status:'',presentTeacher:'',presentRoom:'',checkedTime:'',realStart:'',realEnd:'',notes:'',followUpPending:false,followUpCheckedTime:'',followUpTeacher:'',followUpNotes:''};}
function normalizeRoomChecks(x){const rooms=splitRooms(x.room);const old=Array.isArray(x.roomChecks)?x.roomChecks.map(c=>({...c})):null;let checks=rooms.map(room=>{const found=old?.find(c=>String(c.room||'').trim()===room);return found?{...emptyRoomCheck(room),...found,room}:{...emptyRoomCheck(room)}});if(!old&&x.status&&rooms.length===1){checks=checks.map(c=>({...c,done:true,status:x.status,presentTeacher:x.presentTeacher||'',presentRoom:x.presentRoom||'',checkedTime:x.checkedTime||'',realStart:x.realStart||'',realEnd:x.realEnd||'',notes:x.notes||'',followUpPending:x.status==='Atraso'}));}return checks;}
async function syncScheduleMetadata(){const current=await db.getAll('schedule');const byId=new Map(current.map(x=>[String(x.id),x]));const writes=[];for(const base of INITIAL_DATA.schedule){const old=byId.get(String(base.id));if(!old){writes.push({...base,roomChecks:normalizeRoomChecks(base)});continue;}const merged={...old,...base};for(const key of ['status','presentTeacher','presentRoom','checkedTime','realStart','realEnd','notes','recordStatus','createdAt','updatedAt','verifiedBy','realTime','roomChecks','followUpPending','followUpCheckedTime','followUpTeacher','followUpNotes']){if(Object.prototype.hasOwnProperty.call(old,key))merged[key]=old[key];}merged.roomChecks=normalizeRoomChecks(merged);if(old.recordStatus==null&&old.status)merged.recordStatus='Fiscalizado';writes.push(merged);}if(writes.length)await db.bulkPut('schedule',writes)}
function loadRounds(){try{return JSON.parse(localStorage.getItem('fiscaliza-docente-rounds')||'[]')}catch{return []}}
function saveRounds(){localStorage.setItem('fiscaliza-docente-rounds',JSON.stringify(state.rounds))}
function loadSkippedRounds(){try{return JSON.parse(localStorage.getItem('fiscaliza-docente-skipped-rounds')||'[]')}catch{return []}}
function saveSkippedRounds(){localStorage.setItem('fiscaliza-docente-skipped-rounds',JSON.stringify(state.skippedRounds))}
function roundKey(x){return [x.date,x.id].map(v=>String(v||'').trim()).join('|')}
function skipCurrentRound(){const current=orderedPendingRowsForDate(state.date)[0];if(!current)return null;const key=roundKey(current);if(!state.skippedRounds.includes(key)){state.skippedRounds.push(key);saveSkippedRounds();}return nextRonda();}
function clearSkippedForDate(date){state.skippedRounds=state.skippedRounds.filter(k=>!k.startsWith(String(date)+'|'));saveSkippedRounds();}
function restoreSkippedRound(key){state.skippedRounds=state.skippedRounds.filter(k=>k!==key);saveSkippedRounds();}
function roomProgress(x){const checks=normalizeRoomChecks(x);const done=checks.filter(c=>c.done).length;const pending=checks.filter(c=>!c.done);const followUps=checks.filter(c=>c.followUpPending&&!String(c.presentTeacher||'').trim()&&!String(c.followUpTeacher||'').trim()&&!c.followUpConcludedWithoutTeacher);return {checks,done,total:checks.length,pending,followUps,complete:done===checks.length};}
function roundIsPending(x){return !roomProgress(x).complete;}
function roundNeedsFollowUp(x){return roomProgress(x).followUps.some(c=>!String(c.presentTeacher||'').trim()&&!String(c.followUpTeacher||'').trim()&&!c.followUpConcludedWithoutTeacher);}
function roomStatusSummary(x){const statuses=roomProgress(x).checks.map(c=>c.status).filter(Boolean);if(!statuses.length)return null;if(new Set(statuses).size===1)return statuses[0];return 'Fiscalização concluída';}
function populateTeachers(){
  // A escala pode armazenar vários docentes no mesmo registro, separados por barra ou ponto e vírgula.
  // No campo Professor presente, cada docente deve aparecer como opção individual.
  const names=uniqueTeacherNames([...state.schedule.flatMap(x=>[x.scheduledTeacher,x.presentTeacher,...(x.roomChecks||[]).map(c=>c.presentTeacher)]),...state.inspections.flatMap(x=>[x.scheduledTeacher,x.presentTeacher,x.assignedName]),...INITIAL_DATA.schedule.map(x=>x.scheduledTeacher)]);
  $('#teacherList').innerHTML=[...names.filter(n=>teacherIdentity(n)!==teacherIdentity('Professor não identificado')).map(n=>`<option value="${esc(n)}"></option>`),'<option value="Professor não identificado"></option>'].join('');
}
function render(){try{$('#todayText').textContent=new Date().toLocaleDateString('pt-BR',{day:'2-digit',month:'2-digit',year:'numeric'});const fn={dashboard:dashboard,ronda:ronda,escala:escala,historico:historico,professores:professores,ficha:ficha,salas:salas,relatorios:relatorios,config:config}[state.view];$('#view').innerHTML=fn();if(state.view==='config')updateCloudStatus();}catch(err){console.error(err);showError('Não foi possível renderizar esta tela.');}}
let liveClockTimer=setInterval(()=>{if(state.view==='ronda'||state.view==='dashboard')render();},30000);
function showError(msg){$('#view').innerHTML=`<div class="card empty"><strong>O aplicativo encontrou um erro.</strong><p>${esc(msg)}</p><button class="btn primary" onclick="location.reload()">Recarregar aplicativo</button></div>`}
function pageHead(title,text,actions=''){return `<div class="page-head"><div><h1>${title}</h1><p>${text}</p></div><div class="toolbar">${actions}</div></div>`}
function badge(s){return `<span class="badge ${statusClass(s)}">${esc(s||'Pendente')}</span>`}
function metric(label,n,sub){return `<article class="metric"><span class="label">${label}</span><strong>${n}</strong><small>${sub}</small></article>`}
function pendingRowsForDate(date){const dayRows=state.schedule.filter(x=>x.date===date);const afternoonToday=date===todayISO()&&timeToMinutes(deviceTime())>=12*60;const morningCheckedNoClass=new Set(dayRows.filter(x=>x.unregisteredRoom&&roomShift(x)==='manha'&&roomProgress(x).complete).map(x=>normRoomForMatch(x.room)));const rows=dayRows.filter(x=>roundIsPending(x)&&!state.skippedRounds.includes(roundKey(x))&&!(afternoonToday&&roomShift(x)==='manha')&&!(x.unregisteredRoom&&roomShift(x)==='tarde'&&morningCheckedNoClass.has(normRoomForMatch(x.room)))).sort((a,b)=>Number(!!a.unregisteredRoom)-Number(!!b.unregisteredRoom)||String(a.start||'99:99').localeCompare(String(b.start||'99:99'))||String(a.room||'').localeCompare(String(b.room||''),'pt-BR')||String(a.scheduledTeacher||'').localeCompare(String(b.scheduledTeacher||''),'pt-BR'));const norm=v=>String(v??'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[–—−]/g,'-').toLowerCase().replace(/\s+/g,' ').trim();const seen=new Set();return rows.filter(x=>{const k=[x.date,x.start,x.end,x.period,x.room,x.scheduledTeacher,x.subject].map(norm).join('|');if(seen.has(k))return false;seen.add(k);return true;});}
function sortRoundRows(rows){return [...rows].sort((a,b)=>Number(!!a.unregisteredRoom)-Number(!!b.unregisteredRoom)||(rondaTiming(a).key==='overdue'?-1:0)-(rondaTiming(b).key==='overdue'?-1:0)||String(a.start||'99:99').localeCompare(String(b.start||'99:99'))||String(a.room||'').localeCompare(String(b.room||''),'pt-BR'));}
function orderedPendingRowsForDate(date){return sortRoundRows(pendingRowsForDate(date));}
function rondaGroups(rows){return rows.map(x=>[x]).sort((a,b)=>String(a[0]?.start||'99:99').localeCompare(String(b[0]?.start||'99:99'))||String(a[0]?.room||'').localeCompare(String(b[0]?.room||''),'pt-BR'));}
function nextRonda(){const base=state.date||todayISO();const dates=[...new Set(state.schedule.map(x=>String(x.date||'')).filter(d=>d>=base))].sort();for(const date of dates){const found=orderedPendingRowsForDate(date)[0];if(found)return found;}return null;}
function followUpRowsForDate(date){return state.schedule.filter(x=>x.date===date&&roundNeedsFollowUp(x)).sort((a,b)=>String(a.start||'99:99').localeCompare(String(b.start||'99:99')));}
function dashboard(){
  // Painel calculado a partir das aulas e das salas registradas na Ronda.
  // A escala serve apenas como cadastro das aulas; o status vem de roomChecks.
  const selectedDate=state.date||todayISO();
  const aulas=state.schedule.filter(x=>!x.unregisteredRoom);
  const dateRows=aulas.filter(x=>String(x.date||'')===selectedDate);
  const checksFor=rows=>rows.flatMap(x=>roomProgress(x).checks.map(c=>({...c,_round:x}))).filter(c=>c.room);
  const selectedChecks=checksFor(dateRows);
  const doneChecks=selectedChecks.filter(c=>c.done&&c.status);
  const pendingChecks=selectedChecks.filter(c=>!c.done);
  const countStatus=(status)=>doneChecks.filter(c=>String(c.status||'').toLowerCase()===status.toLowerCase()).length;
  const present=countStatus('Presente');
  const late=countStatus('Atraso');
  const substitute=countStatus('Substituição');
  const absence=doneChecks.filter(c=>['Falta','Professor não localizado'].includes(c.status)).length;
  const justified=countStatus('Justificada');
  const other=Math.max(0,doneChecks.length-present-late-substitute-absence-justified);
  const coverage=selectedChecks.length?Math.round(doneChecks.length/selectedChecks.length*100):0;
  const totalAulas=dateRows.length;
  const completeAulas=dateRows.filter(x=>roomProgress(x).complete).length;
  const nextCandidates=aulas.filter(x=>String(x.date||'')>=todayISO()&&!roomProgress(x).complete&&!state.skippedRounds.includes(roundKey(x))).sort((a,b)=>String(a.date).localeCompare(String(b.date))||String(a.start||'99:99').localeCompare(String(b.start||'99:99')));
  const next=nextCandidates[0]||null;
  const timing=next?rondaTiming(next):null;
  const statusPalette=[['Presente',present,'#16865b'],['Atraso',late,'#d78b18'],['Substituição',substitute,'#536bd8'],['Falta / não localizado',absence,'#d64c58'],['Justificada',justified,'#8065c9'],['Outras situações',other,'#8292a3']];
  let cursor=0; const totalDone=doneChecks.length;
  const gradient=totalDone?`conic-gradient(${statusPalette.map(([label,n,color])=>{const from=cursor;cursor+=n/totalDone*100;return `${color} ${from}% ${cursor}%`;}).join(',')})`:'conic-gradient(#e8edf2 0% 100%)';
  const trend=[]; const anchor=new Date(selectedDate+'T00:00:00');
  for(let i=6;i>=0;i--){const d=new Date(anchor);d.setDate(anchor.getDate()-i);const key=`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;const dayRows=aulas.filter(x=>String(x.date||'')===key);const dayChecks=checksFor(dayRows).filter(c=>c.done&&c.status);trend.push({key,label:d.toLocaleDateString('pt-BR',{weekday:'short'}).replace('.',''),total:dayChecks.length,present:dayChecks.filter(c=>c.status==='Presente').length,occurrences:dayChecks.filter(c=>c.status!=='Presente').length});}
  const maxTrend=Math.max(1,...trend.map(x=>x.total));
  const trendHtml=trend.map(d=>`<div class="exec-trend-col" title="${fmtDate(d.key)}: ${d.total} fiscalização(ões)"><div class="exec-trend-total">${d.total}</div><div class="exec-trend-bar"><i class="exec-trend-presence" style="height:${d.total?d.present/maxTrend*100:0}%"></i><i class="exec-trend-occurrence" style="height:${d.total?d.occurrences/maxTrend*100:0}%"></i></div><span>${esc(d.label)}</span></div>`).join('');
  const recent=checksFor(aulas).filter(c=>c.done&&c.status).sort((a,b)=>String(b._round.date||'').localeCompare(String(a._round.date||''))||String(b.checkedTime||'').localeCompare(String(a.checkedTime||''))).slice(0,7);
  const nextCard=next?`<section class="exec-next ${timing?.key==='overdue'?'is-overdue':''}"><div class="exec-next-icon">${timing?.key==='overdue'?'!':'↗'}</div><div class="exec-next-copy"><span class="exec-eyebrow">${timing?.key==='overdue'?'RONDA EM ATRASO':'PRÓXIMA AULA A FISCALIZAR'}</span><h2>${esc(next.room||'Sala não definida')} <span>${esc(next.start||'--:--')}–${esc(next.end||'--:--')}</span></h2><p>${esc((next.subject||'Disciplina não informada').replace(/\n/g,' • '))} · ${esc(next.scheduledTeacher||'Professor não informado')}</p><small>${fmtDate(next.date)} · ${roomProgress(next).done}/${roomProgress(next).total} sala(s) fiscalizada(s)</small></div><button class="btn primary" data-next-ronda>Continuar ronda <span aria-hidden="true">→</span></button></section>`:`<section class="exec-next exec-next-empty"><div class="exec-next-icon">✓</div><div class="exec-next-copy"><span class="exec-eyebrow">FILA DE RONDAS</span><h2>Não há aulas pendentes para fiscalizar</h2><p>Quando houver uma aula em aberto na Ronda, ela aparecerá aqui.</p></div><button class="btn ghost" data-go="ronda">Abrir Rondas →</button></section>`;
  const statusLegend=statusPalette.map(([label,n,color])=>`<div class="exec-legend-row"><i style="background:${color}"></i><span>${esc(label)}</span><strong>${n}</strong><small>${totalDone?Math.round(n/totalDone*100):0}%</small></div>`).join('');
  const recentHtml=recent.length?recent.map(c=>`<div class="exec-activity-row"><div class="exec-activity-dot ${statusClass(c.status)}"></div><div class="exec-activity-main"><strong>${esc(c._round.scheduledTeacher||c.presentTeacher||'Professor não informado')}</strong><span>${esc(c._round.subject||'Disciplina não informada')} · Sala ${esc(c.room||'—')}</span></div><div class="exec-activity-meta">${badge(c.status)}<small>${fmtDate(c._round.date)}${c.checkedTime?' · '+esc(c.checkedTime):''}</small></div></div>`).join(''):`<div class="exec-empty"><span>▤</span><strong>Nenhuma fiscalização registrada</strong><p>As atividades concluídas na Ronda aparecerão nesta lista automaticamente.</p></div>`;
  return `<div class="exec-dashboard">
    <header class="exec-heading"><div><span class="exec-eyebrow">UNIG · MEDICINA · NOVA IGUAÇU</span><h1>Painel de controle</h1><p>Visão operacional das aulas e fiscalizações registradas na Ronda.</p></div><div class="exec-date-control"><label for="dashboardDate">Data de referência</label><input id="dashboardDate" class="control" type="date" data-dashboard-date value="${esc(selectedDate)}"></div></header>
    ${nextCard}
    <section class="exec-kpis">
      <article class="exec-kpi"><div class="exec-kpi-top"><span>Aulas na Ronda</span><i class="exec-kpi-icon blue">▦</i></div><strong>${totalAulas}</strong><small>${completeAulas} aula(s) com todas as salas fiscalizadas</small><div class="exec-kpi-foot"><span style="width:${totalAulas?completeAulas/totalAulas*100:0}%"></span></div></article>
      <article class="exec-kpi"><div class="exec-kpi-top"><span>Salas fiscalizadas</span><i class="exec-kpi-icon green">✓</i></div><strong>${doneChecks.length}</strong><small>De ${selectedChecks.length} sala(s) previstas na Ronda</small><div class="exec-kpi-foot"><span style="width:${coverage}%"></span></div></article>
      <article class="exec-kpi"><div class="exec-kpi-top"><span>Presenças</span><i class="exec-kpi-icon green">●</i></div><strong>${present}</strong><small>${totalDone?Math.round(present/totalDone*100):0}% das fiscalizações concluídas</small><div class="exec-kpi-accent green"></div></article>
      <article class="exec-kpi"><div class="exec-kpi-top"><span>Ocorrências</span><i class="exec-kpi-icon amber">!</i></div><strong>${doneChecks.length-present}</strong><small>Atrasos, faltas e demais situações</small><div class="exec-kpi-accent amber"></div></article>
    </section>
    <div class="exec-charts-grid">
      <section class="card panel exec-chart-card"><div class="exec-section-head"><div><span class="exec-eyebrow">DISTRIBUIÇÃO</span><h2>Situações registradas</h2><p>Somente fiscalizações concluídas na Ronda de ${fmtDate(selectedDate)}.</p></div><span class="exec-total-pill">${totalDone} registros</span></div><div class="exec-donut-layout"><div class="exec-donut" style="background:${gradient}"><div><strong>${totalDone}</strong><span>fiscalizações</span></div></div><div class="exec-legend">${statusLegend}</div></div></section>
      <section class="card panel exec-chart-card"><div class="exec-section-head"><div><span class="exec-eyebrow">ÚLTIMOS 7 DIAS</span><h2>Volume de fiscalizações</h2><p>Comparativo entre presenças e outras situações registradas.</p></div><span class="exec-chart-key"><i></i> Presenças <i class="amber"></i> Ocorrências</span></div><div class="exec-trend-chart">${trendHtml}</div><div class="exec-trend-axis"><span>${fmtDate(trend[0].key)}</span><span>${fmtDate(trend[6].key)}</span></div></section>
    </div>
    <div class="exec-bottom-grid"><section class="card panel exec-activity-card"><div class="exec-section-head"><div><span class="exec-eyebrow">ATIVIDADE RECENTE</span><h2>Últimas fiscalizações</h2><p>Dados reais registrados nas aulas da Ronda.</p></div><button class="btn ghost small" data-go="historico">Ver histórico →</button></div><div class="exec-activity-list">${recentHtml}</div></section>
      <section class="card panel exec-day-card"><div class="exec-section-head"><div><span class="exec-eyebrow">ACOMPANHAMENTO DIÁRIO</span><h2>Progresso da Ronda</h2><p>${fmtDate(selectedDate)}</p></div></div><div class="exec-day-progress"><div class="exec-day-progress-ring" style="--progress:${coverage*3.6}deg"><div><strong>${coverage}%</strong><span>concluído</span></div></div><div class="exec-day-summary"><div><span>Salas fiscalizadas</span><strong>${doneChecks.length}</strong></div><div><span>Salas restantes</span><strong>${pendingChecks.length}</strong></div><div><span>Aulas concluídas</span><strong>${completeAulas} / ${totalAulas}</strong></div></div></div><button class="btn primary exec-open-rounds" data-go="ronda">Abrir Rondas <span aria-hidden="true">→</span></button></section></div>
  </div>`;
}
// Consolidação exclusivamente na ficha: nenhuma escrita no IndexedDB/Supabase.
function fichaText(value){return normRoomForMatch(value);}
function fichaMinute(value){
  const m=String(value??'').trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  return m&&Number(m[1])<24&&Number(m[2])<60?Number(m[1])*60+Number(m[2]):null;
}
function fichaInterval(row,real=false){
  const parts=real?String(row.realTime||'').split(/\/|\n/):(String(row.plannedTime||'').match(/\d{1,2}:\d{2}(?::\d{2})?/g)||[]);
  const start=fichaMinute((real?row.realStart:row.start)||parts[0]);
  const end=fichaMinute((real?row.realEnd:row.end)||parts[1]);
  return start!==null&&end!==null&&start<end?[start,end]:null;
}
function fichaRoomParts(value){
  const text=fichaText(value).replace(/^sala\s+(?=\d|bloco)/,'');
  if(!text||['sala nao definida','sala nao informada','-'].includes(text))return null;
  const m=text.match(/^(?:bloco\s+([a-z0-9]+)\s*[-:]?\s*(?:sala\s*)?)?(\d+[a-z]?)$/);
  return m?{number:m[2],block:m[1]||''}:{name:text.replace(/\s*-\s*/g,'-')};
}
function fichaRoom(row){
  const room=fichaRoomParts(row.presentRoom||row.plannedRoom||row.room);
  if(room?.number&&!room.block){
    const matches=splitRooms(row.plannedRoom||row.room).map(fichaRoomParts).filter(r=>r?.number===room.number&&r.block);
    const blocks=[...new Set(matches.map(r=>r.block))];
    if(blocks.length===1)room.block=blocks[0];
  }
  return room;
}
function fichaRoomKey(room){return !room?'':room.number?`n:${room.block}:${room.number}`:`s:${room.name}`;}
function fichaRank(a,b){
  const fields=x=>[x.subject,x.period,x.notes,x.scheduledTeacher,x.plannedRoom,x.realStart,x.realEnd].filter(Boolean).length;
  const stamp=x=>String(x.updatedAt||x.createdAt||'');
  // Sala efetiva explícita e registro individual têm preferência; depois a
  // atualização mais recente, Ronda e completude. Não favorece nenhum status.
  return Number(b.explicit)-Number(a.explicit)||Number(b.single)-Number(a.single)||stamp(b.row).localeCompare(stamp(a.row))||Number(b.row.source==='Ronda')-Number(a.row.source==='Ronda')||fields(b.row)-fields(a.row)||String(a.row.id??'').localeCompare(String(b.row.id??''))||a.index-b.index;
}
function fichaUniqueRows(all,identity){
  const byDate=new Map(),rows=[],suppressed=[];
  for(const [index,row] of all.entries()){
    if(!row?.status)continue;
    const date=String(row.date||'').trim(),minute=fichaMinute(row.checkedTime),room=fichaRoom(row);
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||minute===null||!room){rows.push(row);continue;}
    const item={row,index,minute,room,explicit:row._fichaRoomExplicit??Boolean(row.presentRoom),single:!!room.number||!/(?:\s+e\s+|\s*\/\s*|;)/i.test(String(row.presentRoom||row.plannedRoom||row.room||'')),planned:fichaInterval(row),real:fichaInterval(row,true)};
    if(!byDate.has(date))byDate.set(date,[]);byDate.get(date).push(item);
  }
  for(const day of byDate.values()){
    // Número sem bloco só assume um bloco se não houver ambiguidade no dia.
    const blocks=new Map();
    for(const {room:r} of day)if(r.number&&r.block){if(!blocks.has(r.number))blocks.set(r.number,new Set());blocks.get(r.number).add(r.block);}
    for(const {room:r} of day)if(r.number&&!r.block&&blocks.get(r.number)?.size===1)r.block=[...blocks.get(r.number)][0];
    const ordered=[...day].sort(fichaRank),kept=[];
    for(const item of ordered){
      const reason=other=>{
        const same=fichaRoomKey(item.room)===fichaRoomKey(other.room);
        if(same&&item.minute===other.minute)return 'Duplicidade: mesma sala e horário';
        // Uma cópia da mesma aula em minutos distintos só é consolidada se
        // disciplina, situação, período e intervalo previsto coincidirem e
        // ambas as fiscalizações estiverem dentro desse intervalo.
        if(same&&item.planned&&other.planned&&item.planned[0]===other.planned[0]&&item.planned[1]===other.planned[1]&&item.minute>=item.planned[0]&&item.minute<item.planned[1]&&other.minute>=item.planned[0]&&other.minute<item.planned[1]&&fichaText(item.row.subject)&&fichaText(item.row.subject)===fichaText(other.row.subject)&&fichaText(item.row.period)===fichaText(other.row.period)&&fichaText(item.row.status)===fichaText(other.row.status))return 'Duplicidade: mesma aula, sala e situação';
        // Não trata o horário da escala como prova de presença em duas salas.
        if(!same&&item.explicit&&other.explicit&&item.single&&other.single){
          if(item.minute===other.minute)return 'Conflito: duas salas no mesmo minuto';
          if(item.real&&other.real){
            const start=Math.max(item.real[0],other.real[0]),end=Math.min(item.real[1],other.real[1]);
            if(start<end&&item.minute>=start&&item.minute<end&&other.minute>=start&&other.minute<end)return 'Conflito: horários reais simultâneos em salas diferentes';
          }
        }
        return '';
      };
      let match=null,why='';for(const other of kept){const r=reason(other);if(r){match=other;why=r;break;}}
      if(match)suppressed.push({row:item.row,kept:match.row,reason:why});else kept.push(item);
    }
    rows.push(...kept.map(x=>x.row));
  }
  rows.sort((a,b)=>String(b.date||'').localeCompare(String(a.date||''))||(fichaMinute(b.checkedTime)??-1)-(fichaMinute(a.checkedTime)??-1));
  return {rows,suppressed};
}
function teacherAnalytics(){
  const rowsByName=new Map();
  const lessons=new Map(state.schedule.map(x=>[String(x.id),x]));
  const addPresent=(value,row)=>{
    for(const name of splitTeacherNames(value)){
      const key=teacherIdentity(name);
      if(!key||key===teacherIdentity('Professor não identificado'))continue;
      if(!rowsByName.has(key))rowsByName.set(key,{name,rows:[]});
      const group=rowsByName.get(key);
      group.rows.push({...row,teacherFicha:group.name});
    }
  };
  // A ficha pertence somente ao docente efetivamente identificado no campo Professor presente.
  for(const i of state.inspections){
    if(!i.status||i.excludeFromTeacherFicha||!i.presentTeacher||['Professor não identificado','Sala vazia'].includes(i.status))continue;
    const lesson=i.scheduleId!=null?lessons.get(String(i.scheduleId)):null;
    addPresent(i.presentTeacher,{...i,date:i.date||lesson?.date,subject:i.subject||lesson?.subject,period:i.period||lesson?.period,scheduledTeacher:i.scheduledTeacher||lesson?.scheduledTeacher||'',plannedRoom:i.plannedRoom||i.presentRoom||'',presentRoom:i.presentRoom||i.plannedRoom||'',_fichaRoomExplicit:!!i.presentRoom,source:'Histórico'});
  }
  for(const x of state.schedule){
    const checks=normalizeRoomChecks(x);
    for(const c of checks.filter(c=>c.done&&c.status&&!c.excludeFromTeacherFicha)){
      const presentTeacher=c.presentTeacher||(checks.length===1?x.presentTeacher:'')||'';
      if(['Professor não identificado','Sala vazia'].includes(c.status)||!String(presentTeacher).trim())continue;
      const row={...x,status:c.status,scheduledTeacher:x.scheduledTeacher||'',presentTeacher,plannedRoom:c.room,presentRoom:c.presentRoom||c.room,_fichaRoomExplicit:!!c.presentRoom,checkedTime:c.checkedTime||(checks.length===1?x.checkedTime:'')||'',realStart:c.realStart||(checks.length===1?x.realStart:'')||'',realEnd:c.realEnd||(checks.length===1?x.realEnd:'')||'',realTime:'',notes:c.notes||x.notes||'',source:'Ronda',scheduleId:x.id};
      addPresent(row.presentTeacher,row);
    }
  }
  return [...rowsByName.entries()].map(([identity,{name,rows:all}])=>{
    const {rows,suppressed}=fichaUniqueRows(all,identity);
    const done=rows;
    const occurrences=done.filter(x=>x.status!=='Presente').length;
    const present=done.filter(x=>x.status==='Presente').length;
    const late=done.filter(x=>x.status==='Atraso').length;
    const absences=done.filter(x=>['Falta','Professor não localizado'].includes(x.status)||String(x.status).toLowerCase().includes('ausente')).length;
    const rate=done.length?Math.round(present/done.length*100):0;
    return {name,identity,rows,suppressed,done,occurrences,present,late,absences,rate};
  }).sort((a,b)=>a.name.localeCompare(b.name,'pt-BR'));
}
function teacherRows(name){return teacherAnalytics().find(x=>x.identity===teacherIdentity(name))?.rows||[];}
function teacherStatus(a){
  if(!a || a.done.length===0) return {label:'Sem registros',className:'monitor',reason:'Ainda não há nenhuma situação fiscalizada registrada para este professor. Isso não representa uma avaliação negativa.'};
  if(a.absences>0) return {label:'Atenção — faltas registradas',className:'attention',reason:`Há ${a.absences} registro(s) de falta ou professor não localizado. É necessário verificar as ocorrências.`};
  if(a.late>a.present) return {label:'Regularidade baixa',className:'attention',reason:`Foram registrados ${a.late} atraso(s) para ${a.present} presença(s). Os atrasos superam as presenças.`};
  if(a.present>=2*Math.max(1,a.late) && a.present>0) return {label:'Bom desempenho',className:'good',reason:`Há ${a.present} presença(s) e ${a.late} atraso(s), com pelo menos o dobro de presenças em relação aos atrasos e sem faltas registradas.`};
  if(a.present>0 && a.late>0) return {label:'Desempenho intermediário',className:'watch',reason:`Há ${a.present} presença(s) e ${a.late} atraso(s). Vale acompanhar a regularidade nas próximas fiscalizações.`};
  if(a.present>0 && a.late===0) return {label:'Bom desempenho',className:'good',reason:'As situações registradas são presenças, sem atrasos ou faltas registrados.'};
  return {label:'Acompanhamento',className:'watch',reason:'Há situações registradas, mas ainda não há presenças suficientes para classificar o desempenho como bom.'};
}
function ficha(){
  const analytics=teacherAnalytics().find(x=>x.identity===teacherIdentity(state.selectedTeacher)); const name=analytics?.name||state.selectedTeacher;
  if(!analytics) return `${pageHead('Ficha do professor','A ficha é criada somente quando o docente está identificado no campo “Professor presente”.',`<button class="btn ghost" data-back-professores>← Voltar aos professores</button>`)}<div class="empty card">Nenhum registro de professor presente encontrado. Registros em que o docente aparece apenas como escalado não geram ficha.</div>`;
  const s=teacherStatus(analytics), rows=analytics.rows;
  const byStatus=unique(rows.map(x=>x.status)).map(status=>[status,rows.filter(x=>x.status===status).length]);
  const rooms=unique(rows.map(x=>`${x.subject||'Disciplina não informada'} • ${x.presentRoom||x.plannedRoom||x.room||'Sala não informada'}`));
  return `${pageHead('Ficha individual do professor','Dados consolidados exclusivamente das fiscalizações em que o docente consta como professor presente.',`<button class="btn ghost" data-back-professores>← Todos os professores</button>`)}
  <section class="teacher-profile teacher-profile-v2 card"><div class="profile-main"><div class="avatar">${esc(name.split(/\s+/).slice(0,2).map(x=>x[0]).join('').toUpperCase())}</div><div><span class="muted">FICHA INDIVIDUAL · PROFESSOR PRESENTE</span><h2>${esc(name)}</h2><p>${rows.length} fiscalização(ões) válida(s) · duplicatas consolidadas</p></div></div><div class="profile-status ${s.className}"><strong>${s.label}</strong><span>${s.reason}</span></div></section>
  <section class="metrics profile-metrics">${metric('Fiscalizações',rows.length,'registros únicos')}${metric('Presenças',analytics.present,'situação presente')}${metric('Atrasos',analytics.late,'situação atraso')}${metric('Outras ocorrências',analytics.occurrences-analytics.late,'demais situações registradas')}</section>
  <div class="dashboard-grid teacher-info-grid"><section class="card panel"><div class="panel-head"><h2>Distribuição das situações</h2><span class="muted">Somente registros válidos</span></div>${byStatus.length?byStatus.map(([st,n])=>`<div class="kpi"><span>${esc(st)}</span>${badge(st)}<strong style="margin-left:auto">${n}</strong></div>`).join(''):'<div class="empty">Nenhuma situação registrada.</div>'}</section><section class="card panel"><div class="panel-head"><h2>Disciplinas e salas</h2></div>${rooms.length?rooms.map(v=>`<div class="teacher-info-row"><span>${esc(v)}</span></div>`).join(''):'<div class="empty">Sem dados disponíveis.</div>'}</section></div>
  <section class="card panel teacher-records"><div class="panel-head"><div><h2>Registros de fiscalização</h2><span class="muted">Cada cartão corresponde a uma fiscalização única; o docente precisa constar como professor presente.</span></div><span class="badge other">${rows.length} registros</span></div><div class="teacher-record-list">${rows.length?rows.map(x=>`<article class="teacher-record"><div class="teacher-record-top"><div><span class="teacher-record-date">${esc(fmtDate(x.date))}</span><h3>${esc(x.subject||'Disciplina não informada')}</h3></div>${badge(x.status)}</div><div class="teacher-record-fields"><div><small>Professor presente</small><strong>${esc(x.presentTeacher||name)}</strong></div><div><small>Professor escalado</small><strong>${esc(x.scheduledTeacher||'—')}</strong></div><div><small>Horário fiscalizado</small><strong>${esc(x.checkedTime||'Não informado')}</strong></div><div><small>Período</small><strong>${esc(x.period||'—')}</strong></div><div><small>Sala prevista</small><strong>${esc(x.plannedRoom||x.room||'—')}</strong></div><div><small>Sala fiscalizada</small><strong>${esc(x.presentRoom||x.plannedRoom||x.room||'—')}</strong></div><div><small>Origem</small><strong>${esc(x.source||'Fiscalização')}</strong></div></div>${x.notes?`<div class="teacher-record-notes"><small>Observações</small><p>${esc(x.notes)}</p></div>`:''}</article>`).join(''):'<div class="empty">Nenhum registro encontrado.</div>'}</div></section>
  ${analytics.suppressed.length?`<section class="card panel"><details><summary style="cursor:pointer;font-weight:600">Consolidação: ${analytics.suppressed.length} registro(s) não contabilizado(s)</summary><p class="muted">Cópias e conflitos de horário foram retirados dos indicadores da ficha, mas continuam no banco original. Revise os conflitos antes de tomar decisões sobre o docente.</p>${analytics.suppressed.map(({row,kept,reason})=>`<div class="teacher-info-row" style="display:block"><strong>${esc(reason)}</strong><p class="muted">${esc(fmtDate(row.date))} · ${esc(row.checkedTime||'—')} · ${esc(row.presentRoom||row.plannedRoom||'—')} · ${esc(row.status)} (${esc(row.source)})</p><p>Registro mantido: ${esc(kept.checkedTime||'—')} · ${esc(kept.presentRoom||kept.plannedRoom||'—')} · ${esc(kept.status)} (${esc(kept.source)})</p></div>`).join('')}</details></section>`:''}`;
}
function monthlyAnalytics(month){
  const months=[]; const base=new Date(month+'-01T00:00:00'); for(let i=5;i>=0;i--){const d=new Date(base.getFullYear(),base.getMonth()-i,1);const key=`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;const total=state.schedule.filter(x=>String(x.date||'').startsWith(key)&&x.status).length;months.push({key,total,label:d.toLocaleDateString('pt-BR',{month:'short'}).replace('.','')});} const max=Math.max(1,...months.map(x=>x.total)); return months.map(x=>({...x,max}));
}
function miniRow(x){const p=roomProgress(x);const label=p.complete?(p.followUps.length?'Retorno pendente':roomStatusSummary(x)):`${p.done}/${p.total} sala(s) fiscalizada(s)`;return `<div class="kpi"><div><strong>${esc(x.room||'Sala não definida')}</strong><div class="muted">${esc(x.start||'--:--')} — ${esc(x.end||'--:--')} • ${esc(x.period||'')}</div><small>${esc(label)}</small></div><div style="display:flex;align-items:center;gap:8px"><span class="badge ${p.complete?'present':'pending'}">${p.complete?(p.followUps.length?'Retorno':'Fiscalizado'):'Pendente'}</span><button class="btn small primary" data-inspect="${esc(x.id)}">${p.complete?'Abrir':'Fiscalizar'}</button></div></div>`}
function roomCardLine(x,c){return `<div class="room-check-row ${c.done?'is-done':'is-pending'}"><div><strong>${esc(c.room)}</strong><small>${c.done?esc(c.status||'Fiscalizada'):'Ainda não fiscalizada'}${c.followUpPending?' • Retorno necessário':''}</small></div><button class="btn ${c.followUpPending?'primary':'ghost'} small" data-inspect="${esc(x.id)}" data-inspect-room="${esc(c.room)}" data-inspect-mode="${c.followUpPending?'followup':'normal'}">${c.followUpPending?'Retorno':'Abrir'}</button></div>`}
function ronda(){
  const rows=state.schedule.filter(x=>x.date===state.date);
  const pending=orderedPendingRowsForDate(state.date); const groups=pending.map(x=>[x]);
  const skippedRows=state.schedule.filter(x=>x.date===state.date&&roundIsPending(x)&&state.skippedRounds.includes(roundKey(x))); const skippedGroups=rondaGroups(skippedRows);
  const followUps=followUpRowsForDate(state.date);
  const completed=rows.filter(x=>roomProgress(x).complete).length; const selectedToday=state.date===todayISO();
  const overdueGroups=groups.filter(g=>rondaTiming(g[0]).key==='overdue'); const activeGroups=groups.filter(g=>['future','live'].includes(rondaTiming(g[0]).key)); const orderedGroups=groups;
  const current=orderedGroups[0]?.[0]; const currentTiming=current?rondaTiming(current):null; const nowText=deviceTime(); const overdueCount=overdueGroups.length;
  const skippedHtml=skippedGroups.length?`<section class="card panel skipped-rounds"><div class="panel-head"><div><h2>Rondas adiadas</h2><span class="muted">Você pode voltar qualquer uma para a fila.</span></div><button class="btn ghost small" data-clear-skips>Reabrir todas</button></div><div class="route-list">${skippedGroups.map(group=>{const x=group[0],p=roomProgress(x);return `<article class="route-item"><div class="route-index">↩</div><div class="route-info"><strong>${esc(x.room||'Sala não definida')}</strong><span>${esc(x.unregisteredRoom?'Sem aula registrada — verificar se há aula':`${x.start||'--:--'} — ${x.end||'--:--'} • ${x.period||''}`)}</span><small>${p.done}/${p.total} sala(s) fiscalizada(s) • ${esc((x.subject||'').replace(/\n/g,' • '))}</small></div><button class="btn primary small" data-restore-skip="${esc(roundKey(x))}">Voltar para fila</button></article>`}).join('')}</div></section>`:'';
  const followUpHtml=followUps.length?`<section class="card panel followup-panel"><div class="panel-head"><div><h2>Retornos necessários</h2><span class="muted">Professor marcado como atraso precisa ser revisado.</span></div><strong class="badge late">${followUps.reduce((n,x)=>n+roomProgress(x).followUps.length,0)}</strong></div><div class="route-list">${followUps.flatMap(x=>roomProgress(x).followUps.map(c=>`<article class="route-item"><div class="route-index">↻</div><div class="route-info"><strong>${esc(c.room)}</strong><span>${esc(x.start||'--:--')} — ${esc(x.end||'--:--')} • ${esc(x.period||'')}</span><small>${esc(x.scheduledTeacher||'Professor escalado')} • Atraso registrado${c.checkedTime?' às '+esc(c.checkedTime):''}</small></div><div class="followup-actions"><button class="btn primary small" data-inspect="${esc(x.id)}" data-inspect-room="${esc(c.room)}" data-inspect-mode="followup">Verificar chegada</button><button class="btn ghost small" data-conclude-followup="${esc(x.id)}" data-room="${esc(c.room)}">Concluir ronda</button></div></article>`)).join('')}</div></section>`:'';
  const completedRooms=rows.flatMap(x=>roomProgress(x).checks.filter(c=>c.done).map(c=>({x,c})));
  const completedHtml=completedRooms.length?`<section class="card panel completed-rounds"><div class="panel-head"><div><h2>Já fiscalizadas</h2><span class="muted">Cada sala aparece aqui assim que for conferida.</span></div><strong>${completedRooms.length} sala(s)</strong></div><div class="route-list">${completedRooms.map(({x,c})=>`<article class="route-item"><div class="route-index">✓</div><div class="route-info"><strong>${esc(c.room)}</strong><span>${esc(x.start||'--:--')} — ${esc(x.end||'--:--')} • ${esc(x.scheduledTeacher||'Professor não informado')}</span><small>${esc(c.status||'Fiscalizado')}${c.followUpPending?' • retorno necessário':''}${c.presentTeacher?' • '+esc(c.presentTeacher):''}</small></div><button class="btn ghost small" data-inspect="${esc(x.id)}" data-inspect-mode="${c.followUpPending?'followup':'normal'}" data-inspect-room="${esc(c.room)}">${c.followUpPending?'Verificar chegada':'Abrir'}</button></article>`).join('')}</div></section>`:`<section class="card panel"><div class="empty"><strong>Nenhuma sala fiscalizada ainda.</strong><p>As salas concluídas aparecerão aqui após o registro.</p></div></section>`;
  const callout=currentTiming?.key==='overdue'?'⚠ Ronda atrasada — mais de 10 min':currentTiming?.key==='live'?'✓ Horário da aula — faça a ronda agora':'✓ Próxima aula pendente';
  return `${pageHead('Rondas','Cada sala é controlada separadamente. A aula só sai da fila quando todas as salas forem fiscalizadas.',`<span class="device-clock compact">Agora: <strong>${nowText}</strong></span><input class="control" type="date" id="rondaDate" value="${state.date}"><button class="btn ghost" data-new-class>+ Nova aula</button><button class="btn primary" data-next-ronda>Próxima</button>`)}${selectedToday?`<div class="ronda-live card"><div><strong>Horário do dispositivo</strong><span>${nowText}</span></div><div><strong>${overdueCount}</strong><span>ronda(s) atrasada(s)</span></div><div><strong>${orderedGroups.length}</strong><span>ronda(s) pendente(s)</span></div></div>`:''}<div class="ronda-summary"><div><strong>${pending.length}</strong><span>rondas pendentes</span></div><div><strong>${completed}</strong><span>salas/rondas completas</span></div><div><strong>${rows.length}</strong><span>registros no dia</span></div></div>${followUpHtml}${skippedHtml}${current?`<section class="next-focus card ${currentTiming.key==='overdue'?'is-overdue':''}"><div class="next-round-label">${currentTiming.label}</div><div class="next-focus-grid"><div><span class="status-callout ${currentTiming.className}">${callout}</span><span class="muted">${esc(current.start||'--:--')} — ${esc(current.end||'--:--')}</span><h2>${esc(current.room||'Sala não definida')}</h2><p>${esc((current.subject||'').replace(/\n/g,' • '))}</p><div class="teacher-stack"><span>${esc(current.unregisteredRoom?'Sem professor escalado — sala sem aula registrada':(current.scheduledTeacher||'Professor não informado'))}</span></div><div class="room-check-list">${roomProgress(current).checks.map(c=>roomCardLine(current,c)).join('')}</div></div><div style="display:flex;flex-direction:column;gap:8px;align-items:stretch"><button class="btn ghost small" data-skip-ronda>Passar para próxima ronda</button><button class="btn ghost small danger" data-delete-round="${esc(current.id)}">Excluir ronda</button></div></div></section>`:''}${orderedGroups.length>1?`<div class="section-caption"><strong>${overdueGroups.length>0?'Fila de rondas':'Próximas salas'}</strong><span>${selectedToday?'Ordenadas pelo horário do dispositivo':'Em ordem de horário'}</span></div><div class="route-list">${orderedGroups.slice(1).map((group,i)=>{const x=group[0],t=rondaTiming(x),p=roomProgress(x);return `<article class="route-item ${t.key==='overdue'?'is-overdue':''}"><div class="route-index">${i+2}</div><div class="route-info"><strong>${esc(x.room||'Sala não definida')}</strong><span>${esc(x.unregisteredRoom?'Sem aula registrada — verificar se há aula':`${x.start||'--:--'} — ${x.end||'--:--'} • ${x.period||''}`)}</span><small>${p.done}/${p.total} sala(s) fiscalizada(s)${p.followUps.length?' • '+p.followUps.length+' retorno(s)':''}</small></div><span class="route-status ${t.className}">${t.label}</span><button class="btn ghost small" data-inspect="${esc(x.id)}">Abrir</button><button class="btn ghost small danger" data-delete-round="${esc(x.id)}">Excluir</button></article>`}).join('')}</div>`:`<div class="card empty"><strong>${rows.length?'Nenhuma outra ronda na fila.':'Nenhuma aula encontrada nesta data.'}</strong><p>${rows.length?'As rondas adiadas ficam disponíveis para reabertura. Os retornos continuam no bloco “Retornos necessários”.':'Selecione outra data ou cadastre uma nova aula.'}</p></div>`}}`+completedHtml;
}
function escala(){
  let rows=[...state.schedule];
  if(state.date) rows=rows.filter(x=>x.date===state.date);
  if(state.search){const q=state.search.toLowerCase();rows=rows.filter(x=>[x.scheduledTeacher,x.room,x.subject,x.period].some(v=>String(v||'').toLowerCase().includes(q)))}
  if(state.status) rows=rows.filter(x=>x.status===state.status);
  return `${pageHead('Escala docente','Consulte a programação original e use os filtros para encontrar rapidamente uma aula.',`<input class="control" type="date" id="scaleDate" value="${state.date}"><input class="control" id="scaleSearch" value="${esc(state.search)}" placeholder="Buscar professor, sala..."><button class="btn primary" data-new-class>+ Nova aula</button>`)}<div class="table-wrap"><table class="data-table"><thead><tr><th>Horário</th><th>Sala</th><th>Período</th><th>Professor escalado</th><th>Disciplina</th><th>Situação</th><th></th></tr></thead><tbody>${rows.length?rows.map(x=>`<tr><td><strong>${esc(x.start||'')}</strong><br><span class="muted">${esc(x.end||'')}</span></td><td>${esc(x.room||'—')}</td><td>${esc(x.period||'—')}</td><td><strong>${esc(x.scheduledTeacher||'—')}</strong></td><td>${esc((x.subject||'').replace(/\n/g,' • '))}</td><td>${badge(x.status)}</td><td><button class="btn primary small" data-inspect="${esc(x.id)}">Fiscalizar</button></td></tr>`).join(''):`<tr><td colspan="7"><div class="empty"><strong>Nenhum registro encontrado.</strong></div></td></tr>`}</tbody></table></div>`;
}
function historyRows(){
  const linkedScheduleIds=new Set(state.inspections.map(i=>String(i.scheduleId||'')).filter(Boolean));
  const merged=[
    ...state.schedule.filter(x=>!linkedScheduleIds.has(String(x.id))&&(x.status||(Array.isArray(x.roomChecks)&&x.roomChecks.some(c=>c.done&&c.status)))).map(x=>{
      const checks=normalizeRoomChecks(x);
      const doneChecks=checks.filter(c=>c.done&&c.status);
      return {...x,date:x.date,scheduledTeacher:x.scheduledTeacher,presentTeacher:x.presentTeacher||doneChecks.map(c=>c.presentTeacher).filter(Boolean).join(' / '),plannedRoom:x.room,presentRoom:x.presentRoom||doneChecks.map(c=>c.presentRoom||c.room).filter(Boolean).join(' / '),status:x.status||(doneChecks.length===1?doneChecks[0].status:roomStatusSummary(x)),notes:x.notes||doneChecks.map(c=>c.notes).filter(Boolean).join(' • '),checkedTime:x.checkedTime||doneChecks.map(c=>c.checkedTime).filter(Boolean).join(' / '),plannedTime:`${x.start||'—'}${x.end?' – '+x.end:''}`,createdAt:x.updatedAt||x.createdAt||x.date+'T00:00:00',source:x.source||'Ronda',scheduleId:x.id,roomChecks:checks,period:x.period,subject:x.subject,recordStatus:x.recordStatus,followUpPending:x.followUpPending};
    }),
    ...state.inspections.map(x=>({...x,source:x.source||'Histórico',plannedTime:x.plannedTime||x.plannedTimeRange||'',plannedRoom:x.plannedRoom||x.room||''}))
  ];
  const seen=new Set();
  return merged.filter(x=>{
    const key=[x.date,x.scheduledTeacher||x.assignedName,x.presentTeacher,x.presentRoom||x.plannedRoom,x.status,x.subject,x.checkedTime,x.notes].map(v=>String(v||'').trim()).join('|');
    if(seen.has(key)) return false; seen.add(key); return true;
  }).filter(x=>!state.historyMonth||String(x.date||'').startsWith(state.historyMonth))
    .filter(x=>!state.historyStatus||x.status===state.historyStatus||(x.roomChecks||[]).some(c=>c.status===state.historyStatus))
    .filter(x=>{if(!state.historySearch)return true;const q=state.historySearch.toLocaleLowerCase('pt-BR');return [x.date,x.scheduledTeacher,x.assignedName,x.presentTeacher,x.status,x.presentRoom,x.plannedRoom,x.subject,x.period,x.notes,x.source,x.checkedTime].concat((x.roomChecks||[]).flatMap(c=>[c.room,c.status,c.presentTeacher,c.notes,c.checkedTime])).some(v=>String(v||'').toLocaleLowerCase('pt-BR').includes(q));})
    .sort((a,b)=>String(b.date||'').localeCompare(String(a.date||''))||String(b.checkedTime||'').localeCompare(String(a.checkedTime||''))||String(b.createdAt||'').localeCompare(String(a.createdAt||'')));
}
function historico(){
  const allRows=historyRows();
  const statuses=unique(allRows.flatMap(x=>[x.status,...(x.roomChecks||[]).map(c=>c.status)]).filter(Boolean));
  const countStatus=s=>allRows.filter(x=>x.status===s||(x.roomChecks||[]).some(c=>c.status===s)).length;
  const dateTime=v=>{if(!v)return '—';const d=new Date(v);return Number.isNaN(d.getTime())?String(v):d.toLocaleString('pt-BR',{day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'});};
  const recordCard=x=>{
    const checks=(x.roomChecks||[]).filter(c=>c.done||c.status||c.presentTeacher||c.checkedTime||c.notes);
    const room=x.presentRoom||x.plannedRoom||x.room||'—';
    const subject=String(x.subject||'').replace(/\n/g,' • ')||'—';
    const plannedTime=x.plannedTime||([x.start,x.end].filter(Boolean).join(' – '))||'—';
    const checkedTime=x.checkedTime||checks.map(c=>c.checkedTime).filter(Boolean).join(' / ')||'—';
    const status=x.status||(checks.find(c=>c.done&&c.status)||{}).status||'Fiscalizado';
    const teacher=x.scheduledTeacher||x.assignedName||'Não informado';
    const present=x.presentTeacher||checks.map(c=>c.presentTeacher).filter(Boolean).join(' / ')||'Não informado';
    const field=(label,value,extra='')=>`<div class="hr23-field ${extra}"><span>${label}</span><strong>${esc(value||'—')}</strong></div>`;
    const rooms=checks.length?`<section class="hr23-rooms"><div class="hr23-section-title"><span class="hr23-section-icon">⌂</span><div><strong>Detalhamento por sala</strong><small>${checks.length} sala(s) vinculada(s) a este registro</small></div></div><div class="hr23-room-grid">${checks.map(c=>`<article class="hr23-room"><div class="hr23-room-top"><strong>Sala ${esc(c.presentRoom||c.room||'—')}</strong>${badge(c.status|| (c.done?'Fiscalizada':'Não fiscalizada'))}</div><div class="hr23-room-lines"><div><span>Professor presente</span><strong>${esc(c.presentTeacher||'Não informado')}</strong></div><div><span>Horário fiscalizado</span><strong>${esc(c.checkedTime||'—')}</strong></div>${c.notes?`<div><span>Observação</span><strong>${esc(c.notes)}</strong></div>`:''}${c.followUpPending?'<span class="hr23-followup">Retorno necessário</span>':''}</div></article>`).join('')}</div></section>`:'';
    const searchText=[x.date,teacher,present,status,room,subject,x.period,x.notes,x.source,checkedTime,...checks.flatMap(c=>[c.room,c.status,c.presentTeacher,c.notes,c.checkedTime])].join(' ').toLocaleLowerCase('pt-BR');
    return `<article class="hr23-record" data-history-record data-search-text="${esc(searchText)}"><header class="hr23-record-head"><div class="hr23-date-mark"><span>DATA DA RONDA</span><strong>${esc(fmtDate(x.date))}</strong><small>${esc(x.day||'Registro de fiscalização')}</small></div><div class="hr23-status-block">${badge(status)}<span class="hr23-source">${esc(x.source||'Ronda')}</span></div></header><div class="hr23-people"><div class="hr23-person"><span class="hr23-label">PROFESSOR ESCALADO</span><strong>${esc(teacher)}</strong></div><div class="hr23-person"><span class="hr23-label">PROFESSOR PRESENTE</span><strong>${esc(present)}</strong></div></div><section class="hr23-section"><div class="hr23-section-title"><span class="hr23-section-icon">▤</span><div><strong>Informações da aula</strong><small>Dados vinculados à fiscalização</small></div></div><div class="hr23-fields">${field('Disciplina',subject)}${field('Período',x.period||'—')}${field('Sala prevista',x.plannedRoom||x.room||'—')}${field('Sala fiscalizada',room)}${field('Horário da aula',plannedTime)}${field('Horário fiscalizado',checkedTime,'hr23-highlight')}${field('Atualizado em',dateTime(x.updatedAt||x.createdAt))}${field('Estado do registro',x.recordStatus||'Fiscalização registrada')}${field('Origem',x.source||'Ronda')}</div></section>${rooms}<section class="hr23-notes"><span class="hr23-label">OBSERVAÇÕES</span><p>${esc(x.notes||'Nenhuma observação registrada.')}</p></section><footer class="hr23-actions"><small>${x.scheduleId?'Registro vinculado à Ronda':'Registro histórico'}${x.followUpPending?' · retorno pendente':''}</small><div>${x.scheduleId?`<button class="btn ghost small" data-edit-history="${esc(x.scheduleId)}">Editar registro</button>`:''}<button class="btn ghost small danger" data-delete-history="${esc(x.scheduleId||'')}" data-delete-history-inspection="${x.scheduleId?'':esc(x.id||'')}">Excluir</button></div></footer></article>`;
  };
  const list=allRows.length?`<div class="hr23-list">${allRows.map(recordCard).join('')}</div><div class="card empty history-search-empty" style="display:none"><strong>Nenhum registro corresponde à busca.</strong><p>Altere o termo pesquisado ou os filtros.</p></div>`:`<div class="hr23-empty"><div class="hr23-empty-icon">⌕</div><strong>Nenhum registro encontrado</strong><p>Altere o mês ou a situação para consultar outros registros.</p></div>`;
  return `${pageHead('Histórico','Consulte cada fiscalização em um registro completo. Os horários reais de início e término não são exibidos; o horário fiscalizado fica em destaque.',`<input class="control" type="month" id="historyMonth" value="${state.historyMonth}"><select class="control" id="historyStatus"><option value="">Todas as situações</option>${statuses.map(s=>`<option value="${esc(s)}" ${state.historyStatus===s?'selected':''}>${esc(s)}</option>`).join('')}</select><button class="btn ghost" data-new-class>+ Nova aula</button><button class="btn ghost" id="exportHistory">Exportar CSV</button>`)}<section class="hr23-toolbar"><div><span class="hr23-eyebrow">CONSULTA E RASTREABILIDADE</span><h2>Registros de fiscalização</h2><p>Informações completas, organizadas por registro e por sala.</p></div><label class="hr23-search"><span>Buscar no histórico</span><input class="control" id="historySearch" value="${esc(state.historySearch)}" placeholder="Professor, disciplina, sala, observação..."></label></section><div class="hr23-summary"><div><span>Registros encontrados</span><strong>${allRows.length}</strong><small>Após aplicar os filtros</small></div><div><span>Presenças</span><strong>${countStatus('Presente')}</strong><small>Fiscalizações registradas</small></div><div><span>Atrasos</span><strong>${countStatus('Atraso')}</strong><small>Ocorrências identificadas</small></div><div><span>Outras situações</span><strong>${allRows.filter(x=>x.status&& !['Presente','Atraso'].includes(x.status)).length}</strong><small>Demais registros</small></div></div><div class="hr23-results-head"><strong>Histórico detalhado</strong><span>${allRows.length} registro(s)</span></div>${list}`;
}
function historyRowsForMonth(month){return historyRowsWithoutFilter(month)}
function historyRowsWithoutFilter(month){const merged=[...state.schedule.filter(x=>x.status).map(x=>({date:x.date,scheduledTeacher:x.scheduledTeacher,presentTeacher:x.presentTeacher,plannedRoom:x.room,presentRoom:x.presentRoom,status:x.status,notes:x.notes,createdAt:x.createdAt||x.date+'T00:00:00',scheduleId:x.id})),...state.inspections.map(x=>({...x}))];const seen=new Set();return merged.filter(x=>{const key=[x.date,x.scheduledTeacher||x.assignedName,x.presentTeacher,x.presentRoom||x.plannedRoom,x.status,x.notes].map(v=>String(v||'').trim()).join('|');if(seen.has(key))return false;seen.add(key);return true;}).filter(x=>String(x.date||'').startsWith(month));}
function professores(){
  const analytics=teacherAnalytics();
  return `${pageHead('Professores','Cada docente possui uma ficha automática baseada nas fiscalizações registradas.',`<input class="control" id="teacherSearch" placeholder="Buscar professor...">`)}
  <section class="metrics">${metric('Docentes',analytics.length,'com histórico fiscalizado')}${metric('Regularidade alta',analytics.filter(x=>teacherStatus(x).className==='good').length,'indicador automático')}${metric('Acompanhamento',analytics.filter(x=>['watch','attention'].includes(teacherStatus(x).className)).length,'merecem consulta')}${metric('Registros',state.schedule.filter(x=>x.status).length,'fiscalizações')}</section>
  <div class="list-cards" id="teacherCards">${analytics.length?analytics.map(x=>{const s=teacherStatus(x);return `<button class="teacher-card teacher-card-btn" data-teacher="${esc(x.name)}" data-name="${esc(normalizedTeacherName(x.name))}"><div class="teacher-card-main"><strong>${esc(x.name)}</strong><small>${x.done.length} situação(ões) registrada(s) • ${x.occurrences} ocorrência(s)</small></div><span class="profile-status mini ${s.className}">${s.label}</span><span class="teacher-arrow">→</span></button>`}).join(''):`<div class="empty card">Nenhum professor cadastrado na escala.</div>`}</div>`;
}
function salas(){const rooms=unique(state.schedule.map(x=>x.room));return `${pageHead('Salas','Mapa operacional das salas que aparecem na escala docente.') }<div class="room-grid">${rooms.map(r=>{const count=state.schedule.filter(x=>x.room===r).length;return `<article class="room-card"><div class="room-name">${esc(r)}</div><div class="room-subject">${count} registros na base</div><span class="badge other">Bloco K • Medicina</span></article>`}).join('')}</div>`}
function rondaReportRowsForPeriod(matches){
 // O relatório usa somente aulas que ainda existem na aba Ronda. Assim, uma aula
 // removida da Ronda não reaparece no relatório por causa de uma fiscalização órfã.
 const activeRows=state.schedule.filter(matches);
 const activeIds=new Set(activeRows.map(x=>String(x.id)));
 const inspections=state.inspections.filter(i=>i.status&&activeIds.has(String(i.scheduleId||'')));
 const rows=[];
 for(const lesson of activeRows){
   const linked=inspections.filter(i=>String(i.scheduleId||'')===String(lesson.id));
   if(linked.length){
     for(const i of linked){const realParts=String(i.realTime||'').split('/');rows.push({...i,date:i.date||lesson.date,day:i.day||lesson.day,start:i.start||lesson.start,end:i.end||lesson.end,plannedTime:i.plannedTime||`${lesson.start||'—'}${lesson.end?' – '+lesson.end:''}`,scheduledTeacher:i.scheduledTeacher||lesson.scheduledTeacher,subject:i.subject||lesson.subject,period:i.period||lesson.period,plannedRoom:i.plannedRoom||lesson.room,presentRoom:i.presentRoom||i.plannedRoom||lesson.room,room:i.room||i.presentRoom||i.plannedRoom||lesson.room,checkedTime:i.checkedTime||'',realStart:i.realStart||realParts[0]||'',realEnd:i.realEnd||realParts[1]||'',reportSource:'Ronda'});}
     continue;
   }
   // Compatibilidade com aulas antigas cujo resultado foi gravado diretamente na aula.
   const checks=normalizeRoomChecks(lesson).filter(c=>c.done&&c.status&&!/^pendente$/i.test(String(c.status).trim()));
   if(checks.length){
     for(const c of checks) rows.push({...lesson,status:c.status,presentTeacher:c.presentTeacher||lesson.presentTeacher||'',plannedRoom:c.room||lesson.room,presentRoom:c.presentRoom||c.room||lesson.room,room:c.room||lesson.room,checkedTime:c.checkedTime||lesson.checkedTime||'',realStart:c.realStart||lesson.realStart||'',realEnd:c.realEnd||lesson.realEnd||'',notes:c.notes||lesson.notes||'',reportSource:'Ronda'});
   } else if(lesson.status&&!/^pendente$/i.test(String(lesson.status).trim())) {
     rows.push({...lesson,plannedRoom:lesson.room,presentRoom:lesson.presentRoom||lesson.room,reportSource:'Ronda'});
   }
 }
 return rows.sort((a,b)=>String(a.date||'').localeCompare(String(b.date||''))||String(a.start||a.plannedTime||'').localeCompare(String(b.start||b.plannedTime||''))||String(a.scheduledTeacher||'').localeCompare(String(b.scheduledTeacher||''),'pt-BR'));
}
function reportRowsForMonth(month){return dedupeReportRows(rondaReportRowsForPeriod(x=>String(x.date||'').startsWith(month)));}
function dedupeReportRows(rows){const seen=new Set();return rows.filter(x=>{const norm=v=>String(v??'').replace(/\s+/g,' ').trim().toLocaleLowerCase('pt-BR');const key=[x.scheduleId||'',x.date||'',x.start||x.plannedTime||'',x.end||'',x.plannedRoom||x.room||'',x.presentRoom||'',x.status||'',x.scheduledTeacher||x.assignedName||'',x.presentTeacher||'',x.subject||'',x.period||'',x.checkedTime||'',x.realStart||'',x.realEnd||'',x.notes||''].map(norm).join('|');if(seen.has(key))return false;seen.add(key);return true;});}
function reportRowsForDay(day){return dedupeReportRows(rondaReportRowsForPeriod(x=>String(x.date||'')===String(day)));}
function relatorios(){
 const day=$('#dailyReportDate')?.value||state.date; const daily=reportRowsForDay(day);
 const reportable=daily.filter(x=>x.status&&!/^pendente$/i.test(String(x.status).trim()));
 const month=$('#reportMonth')?.value||state.date.slice(0,7); const occurrences=reportRowsForMonth(month);
 const teachers=unique(occurrences.filter(x=>!['Professor não identificado','Sala vazia'].includes(x.status)).map(x=>x.scheduledTeacher||x.presentTeacher).filter(Boolean));
 const counts=occurrences.reduce((m,x)=>{m[x.status]=(m[x.status]||0)+1;return m},{});
 const statuses=reportable.reduce((m,x)=>{const status=String(x.status).trim();m[status]=(m[status]||0)+1;return m},{});
 const total=daily.length, checked=reportable.length, reportTotal=reportable.length;
 const late=reportable.filter(x=>/atras/i.test(x.status||'')||(/presente/i.test(x.status||'')&&x.realStart&&x.start&&timeToMinutes(x.realStart)>timeToMinutes(x.start))).length;
 const search=esc(state.dailySearch||''); const filter=state.dailyFilter||'all'; const q=(state.dailySearch||'').toLocaleLowerCase('pt-BR');
 const filtered=reportable.filter(x=>{const hay=[x.scheduledTeacher,x.presentTeacher,x.room,x.presentRoom,x.subject,x.period,x.status,x.notes].join(' ').toLocaleLowerCase('pt-BR');return (!q||hay.includes(q))&&(filter==='all'||(filter==='late'?/atras/i.test(x.status||'')||(/presente/i.test(x.status||'')&&x.realStart&&x.start&&timeToMinutes(x.realStart)>timeToMinutes(x.start)):filter.startsWith('status:')?String(x.status||'')===filter.slice(7):String(x.status||'').toLowerCase().includes(filter)));});
 const palette=['#315f91','#25a56a','#e5a000','#d64545','#8b5cf6','#64748b']; let offset=0; const slices=Object.entries(statuses).map(([name,n],i)=>{const start=offset;offset+=reportTotal?n/reportTotal*100:0;return {name,n,start,end:offset,color:palette[i%palette.length]}});
 const pie=slices.length?`<div class="daily-pie" style="background:conic-gradient(${slices.map(s=>`${s.color} ${s.start}% ${s.end}%`).join(',')})"><div class="daily-pie-hole"><strong>${total}</strong><span>registros</span></div></div><div class="daily-legend">${slices.map(s=>`<div><i style="background:${s.color}"></i><span>${esc(s.name)}</span><strong>${s.n}</strong></div>`).join('')}</div>`:'<div class="empty">Sem dados para montar o gráfico.</div>';
 return `${pageHead('Relatórios','Acompanhe o dia em poucos segundos e consulte ocorrências por professor, situação ou sala.',`<button class="btn primary" id="generateDailyPdf">Relatório diário / PDF</button><button class="btn ghost" id="exportCsv">Exportar CSV mensal</button>`)}
 <section class="card panel daily-report-panel"><div class="daily-report-head"><div><span class="eyebrow">RELATÓRIO OPERACIONAL</span><h2>Resumo diário</h2><p class="muted">Visão consolidada das aulas que estão na Ronda e das fiscalizações registradas.</p></div><label class="daily-date-label">Data do relatório<input class="control" type="date" id="dailyReportDate" value="${esc(day)}"></label></div>
 <div class="daily-kpis"><div class="daily-kpi"><span>Aulas na Ronda</span><strong>${state.schedule.filter(x=>String(x.date||'')===day).length}</strong><small>programadas para o dia</small></div><div class="daily-kpi success"><span>Presenças registradas</span><strong>${daily.filter(x=>/presente/i.test(x.status||'')&&!/não identificado/i.test(x.status||'')).length}</strong><small>professores identificados como presentes</small></div><div class="daily-kpi"><span>Registros fiscalizados</span><strong>${checked}</strong><small>com situação registrada</small></div><div class="daily-kpi attention"><span>Atrasos identificados</span><strong>${late}</strong><small>conforme situação/horário</small></div><div class="daily-kpi"><span>Outras ocorrências</span><strong>${daily.filter(x=>x.status&&!/presente/i.test(x.status)).length}</strong><small>ausências, substituições e demais situações</small></div></div>
 <div class="daily-insights-grid"><div class="daily-chart-card"><div class="panel-head"><h3>Situações do dia</h3><span class="muted">${fmtDate(day)}</span></div><div class="daily-chart-content">${pie}</div></div><div class="daily-note-card"><h3>Leitura rápida</h3><p>${total?`Foram encontrados <strong>${total}</strong> registros para a data. <strong>${checked}</strong> já possuem situação preenchida${late?`, com <strong>${late}</strong> possível(is) atraso(s) para revisar`:'; nenhum atraso foi identificado pelos dados disponíveis'}.`:'Não há aulas ou fiscalizações registradas para esta data.'}</p><div class="daily-progress"><div><span>Registros com situação</span><strong>${checked}</strong></div><div class="daily-progress-track"><i style="width:${total?checked/total*100:0}%"></i></div></div><button class="btn ghost small" id="showDailyLate">Ver somente atrasos</button></div></div>
 <div class="daily-status-overview"><div class="panel-head"><div><h3>Todas as situações</h3><p class="muted">Distribuição atualizada conforme os registros do dia são preenchidos.</p></div><span class="daily-result-count">${Object.keys(statuses).length} categoria(s)</span></div><div class="daily-status-grid">${Object.entries(statuses).sort((a,b)=>{if(a[0]==='Presente')return -1;if(b[0]==='Presente')return 1;return b[1]-a[1]||a[0].localeCompare(b[0],'pt-BR')}).map(([name,n],i)=>`<button class="daily-status-chip" data-status-chip="${esc(name)}" title="Filtrar por ${esc(name)}"><span class="daily-status-dot" style="background:${palette[i%palette.length]}"></span><span>${esc(name)}</span><strong>${n}</strong></button>`).join('')||'<div class="empty">As situações aparecerão aqui conforme forem registradas.</div>'}</div></div></section>
 <section class="card panel daily-search-panel"><div class="panel-head"><div><h2>Pesquisar registros do dia</h2><p class="muted">Busque pelo nome do professor, sala, disciplina ou observação.</p></div><span class="daily-result-count">${filtered.length} resultado(s)</span></div><div class="daily-search-controls"><input class="control" id="dailyTeacherSearch" value="${search}" placeholder="Ex.: nome do professor, sala 507…"><select class="control" id="dailyStatusFilter"><option value="all" ${filter==='all'?'selected':''}>Todas as situações</option><option value="late" ${filter==='late'?'selected':''}>Atrasos</option><option value="substit" ${filter==='substit'?'selected':''}>Substituições</option><option value="ausente" ${filter==='ausente'?'selected':''}>Ausências</option><option value="just" ${filter==='just'?'selected':''}>Justificadas</option>${filter.startsWith('status:')?`<option value="${esc(filter)}" selected>${esc(filter.slice(7))}</option>`:''}</select><button class="btn ghost" id="clearDailySearch">Limpar</button></div>
 ${filtered.length?`<div class="daily-record-list">${filtered.slice(0,150).map((x,i)=>{const status=String(x.status||'Sem situação');const time=x.start&&x.end?`${x.start}–${x.end}`:(x.plannedTime||'Horário não informado');const room=x.presentRoom||x.plannedRoom||x.room||'Não informada';const isLate=/atras/i.test(status)||(/presente/i.test(status)&&x.realStart&&x.start&&timeToMinutes(x.realStart)>timeToMinutes(x.start));return `<article class="daily-record-card ${isLate?'is-late':''}"><header class="daily-record-card-head"><div class="daily-record-time"><span>HORÁRIO DA AULA</span><strong>${esc(time)}</strong>${x.realStart||x.realEnd?`<small>Real: ${esc(x.realStart||'—')}${x.realEnd?' – '+esc(x.realEnd):''}</small>`:''}</div><div class="daily-record-status">${badge(status)}<small>${isLate?'Revisar horário':'Situação registrada'}</small></div></header><div class="daily-record-subject"><span>DISCIPLINA / PERÍODO</span><strong>${esc(x.subject||'Disciplina não informada')}</strong><small>${esc(x.period||'Período não informado')}</small></div><div class="daily-record-people"><div><span>PROFESSOR ESCALADO</span><strong>${esc(x.scheduledTeacher||x.assignedName||'Não informado')}</strong></div><div><span>PROFESSOR PRESENTE</span><strong>${esc(x.presentTeacher||'Não informado')}</strong></div></div><div class="daily-record-meta"><div><span>SALA PREVISTA</span><strong>${esc(x.plannedRoom||x.room||'Não informada')}</strong></div><div><span>SALA FISCALIZADA</span><strong>${esc(room)}</strong></div><div><span>HORÁRIO DA FISCALIZAÇÃO</span><strong>${esc(x.checkedTime||'Não informado')}</strong></div></div><div class="daily-record-notes"><span>OBSERVAÇÃO</span><p>${esc(x.notes||'Nenhuma observação registrada.')}</p></div></article>`}).join('')}${filtered.length>150?`<p class="muted">Exibindo 150 de ${filtered.length} registros. Refine a busca para localizar um registro.</p>`:''}</div>`:'<div class="empty">Nenhum registro corresponde aos filtros. Tente outra busca ou selecione outra situação.</div>'}</section>
 <details class="monthly-report-details" open><summary>Relatório mensal completo <span class="muted">${fmtMonth(month)}</span></summary><div class="report-layout"><section class="card panel"><div class="panel-head"><h2>Resumo do mês</h2></div><div class="monthly-report-tools"><input class="control" type="month" id="reportMonth" value="${month}"><button class="btn primary" id="generatePdf">Gerar PDF mensal</button></div><div class="kpi"><span>Total de fiscalizações registradas</span><strong>${occurrences.length}</strong></div><div class="kpi"><span>Professores identificados fiscalizados</span><strong>${teachers.length}</strong></div><div class="kpi"><span>Professor não identificado</span><strong>${counts['Professor não identificado']||0}</strong></div><div class="kpi"><span>Sala vazia</span><strong>${counts['Sala vazia']||0}</strong></div>${Object.entries(counts).sort((a,b)=>b[1]-a[1]).map(([n,v])=>`<div class="kpi"><span>${esc(n)}</span><strong>${v}</strong></div>`).join('')||'<div class="empty">Nenhuma fiscalização com situação registrada no período selecionado.</div>'}</section><section class="card panel"><div class="panel-head"><h2>Prévia dos registros</h2><span class="muted">${fmtMonth(month)}</span></div>${occurrences.length?`<div class="monthly-record-cards">${occurrences.map((x,i)=>`<article class="monthly-record-card"><div class="monthly-record-card-head"><div><span class="record-index">REGISTRO ${String(i+1).padStart(2,'0')}</span><h3>${esc(x.subject||'Disciplina não informada')}</h3><p>${fmtDate(x.date)}${x.day?' · '+esc(x.day):''} · ${esc(x.period||'Período não informado')}</p></div><div class="record-status">${badge(x.status||'Sem situação')}</div></div><div class="monthly-record-fields"><div><span>Horário da aula</span><strong>${esc(x.start&&x.end?x.start+'–'+x.end:(x.plannedTime||'—'))}</strong>${x.realStart||x.realEnd?`<small>Real: ${esc(x.realStart||'—')}${x.realEnd?'–'+esc(x.realEnd):''}</small>`:''}</div><div><span>Horário fiscal</span><strong>${esc(x.checkedTime||'Não informado')}</strong></div><div><span>Professor escalado</span><strong>${esc(x.scheduledTeacher||x.assignedName||'—')}</strong></div><div><span>Professor presente</span><strong>${esc(x.presentTeacher||'—')}</strong></div><div><span>Sala prevista</span><strong>${esc(x.plannedRoom||x.room||'—')}</strong></div><div><span>Sala fiscalizada</span><strong>${esc(x.presentRoom||x.room||x.plannedRoom||'—')}</strong></div></div><div class="monthly-record-notes"><span>Observações</span><p>${esc(x.notes||'Nenhuma observação registrada.')}</p></div></article>`).join('')}</div>`:'<div class="empty">Nenhuma fiscalização com situação registrada no período.</div>'}</section></div></details>`;
}

function config(){return `${pageHead('Configurações','Preferências, segurança dos dados e atualização do aplicativo.') }<div class="dashboard-grid"><section class="card panel"><div class="panel-head"><h2>Identificação</h2></div><label class="muted">Responsável<input class="control" style="width:100%;margin-top:6px" id="cfgResponsible" value="${esc(state.settings.responsible||APP_META.responsible)}"></label><br><button class="btn primary" id="saveConfig">Salvar alterações</button></section><section class="card panel"><div class="panel-head"><h2>Dados</h2></div><p class="muted">O aplicativo usa IndexedDB no navegador para manter os registros neste dispositivo.</p><div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn ghost" id="backupBtn">Fazer backup</button><label class="btn ghost">Restaurar backup<input type="file" id="restoreFile" accept="application/json" hidden></label></div></section><section class="card panel"><div class="panel-head"><h2>Backup na nuvem — Supabase</h2></div><p class="muted">Os registros continuam neste dispositivo até você entrar e sincronizar. A sincronização envia os dados locais e baixa somente registros ausentes; não apaga registros na nuvem.</p><div id="cloudStatus" class="muted" style="margin:8px 0">Verificando sessão...</div><div id="cloudLoginFields"><label class="muted">E-mail do Supabase<input class="control" style="width:100%;margin-top:6px" type="email" id="cloudEmail" autocomplete="username" placeholder="seu e-mail"></label><br><label class="muted">Senha<input class="control" style="width:100%;margin-top:6px" type="password" id="cloudPassword" autocomplete="current-password" placeholder="Senha do usuário Supabase"></label><br><button class="btn primary" id="cloudLogin">Entrar no Supabase</button></div><div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px"><button class="btn primary" id="cloudSync">Sincronizar agora</button><button class="btn ghost" id="cloudLogout">Sair da conta</button></div><small class="muted">Importante: mantenha backups locais. Se houver conflito na mesma chave, a cópia local prevalece nesta versão.</small></section><section class="card panel"><div class="panel-head"><h2>Atualizações</h2><span id="updateStatus" class="muted">Versão atual: V6.36.0</span></div><p class="muted">Verifique se existe uma nova versão publicada e atualize sem apagar seus registros locais.</p><button class="btn primary" id="checkUpdate">Verificar atualização</button></section></section></div>`}

// Delegação de eventos da tela atual: não é necessário reanexar listeners após cada renderização.
document.addEventListener('change',async e=>{if(e.target.classList.contains('fTeacherEntry')&&e.target.value.trim()==='Professor não identificado'){const status=$('#fStatus');if(status)status.value='Professor não identificado';const notes=$('#fNotes');if(notes&&!notes.value.trim())notes.value='Professor não identificado; registro mantido somente por sala e horário, sem vínculo com docente.';}if(e.target.id==='fStatus'&&e.target.value==='Professor não identificado'){const teacher=$('#fTeacher');if(teacher)teacher.value='';const extras=$('#extraTeachers');if(extras)extras.innerHTML='';const notes=$('#fNotes');if(notes&&!notes.value.trim())notes.value='Professor já estava ministrando a aula quando a fiscalização chegou; não foi possível identificar o nome. Este registro não será vinculado à ficha de nenhum professor.';}if(e.target.id==='fTargetRoom'){const id=$('#inspectionId')?.value;const x=state.schedule.find(r=>String(r.id)===String(id));if(x){const c=roomProgress(x).checks.find(c=>c.room===e.target.value);if(c){$('#fStatus').value=c.status||'';const savedTeachers=String(c.presentTeacher||'').split(/\s*\/\s*|\s*;\s*|\s*\|\s*|\s*\n\s*/).map(v=>v.trim()).filter(Boolean);$('#fTeacher').value=savedTeachers[0]||'';$('#extraTeachers').innerHTML='';savedTeachers.slice(1).forEach(name=>{const wrap=$('#extraTeachers');const row=document.createElement('div');row.className='extra-teacher-row';row.style.cssText='display:flex;gap:6px;align-items:end;margin-top:6px';const label=document.createElement('label');label.style.flex='1';label.textContent='Outro professor presente';const input=document.createElement('input');input.className='control fTeacherEntry';input.setAttribute('list','teacherList');input.setAttribute('autocomplete','off');input.value=name;input.placeholder='Nome do professor';label.appendChild(input);const remove=document.createElement('button');remove.type='button';remove.className='btn ghost small danger';remove.textContent='Remover';remove.addEventListener('click',()=>row.remove());row.append(label,remove);wrap.appendChild(row);});$('#fRoom').value=c.presentRoom||c.room||'';$('#fChecked').value=c.checkedTime||'';$('#fStart').value=c.realStart||'';$('#fEnd').value=c.realEnd||'';$('#fNotes').value=c.notes||'';}}return;}if(e.target.id==='rondaDate'||e.target.id==='scaleDate'){state.date=e.target.value;await ensureUnregisteredRooms(state.date);await reload();render()}if(e.target.id==='historyMonth'){state.historyMonth=e.target.value;render()}if(e.target.id==='historyStatus'){state.historyStatus=e.target.value;render()}if(e.target.id==='reportMonth'){state.date=e.target.value+'-01';render()}if(e.target.id==='dailyReportDate'){state.date=e.target.value||todayISO();render()}if(e.target.id==='dailyStatusFilter'){state.dailyFilter=e.target.value;render()}if(e.target.id==='restoreFile'){await restoreBackup(e.target.files?.[0])}});
document.addEventListener('input',e=>{if(e.target.id==='scaleSearch'){state.search=e.target.value;render()}if(e.target.id==='teacherSearch'){$$('#teacherCards .teacher-card').forEach(c=>c.style.display=c.dataset.name.includes(normalizedTeacherName(e.target.value))?'':'none')}if(e.target.id==='historySearch'){const q=e.target.value.toLocaleLowerCase('pt-BR');$$('[data-history-record]').forEach(card=>card.style.display=card.dataset.searchText.includes(q)?'':'none');const visible=$$('[data-history-record]').filter(card=>card.style.display!=='none').length;const empty=$('.history-search-empty');if(empty)empty.style.display=visible?'none':'';}if(e.target.id==='dailyTeacherSearch'){state.dailySearch=e.target.value;render();const input=$('#dailyTeacherSearch');if(input){input.focus();input.setSelectionRange(input.value.length,input.value.length)} } });
document.addEventListener('click',async e=>{if(e.target.closest('[data-new-class]')){openNewClass()}if(e.target.id==='exportHistory'){exportHistory()}if(e.target.id==='exportCsv'){exportCSV()}if(e.target.id==='generatePdf'){generateMonthlyPdf()}if(e.target.id==='generateDailyPdf'){generateDailyPdf()}if(e.target.id==='showDailyLate'){state.dailyFilter='late';render()}const statusChip=e.target.closest('[data-status-chip]');if(statusChip){state.dailyFilter='status:'+statusChip.dataset.statusChip;render()}if(e.target.id==='clearDailySearch'){state.dailySearch='';state.dailyFilter='all';render()} if(e.target.id==='saveConfig'){await saveConfig()}if(e.target.id==='cloudLogin'){await cloudLogin()}if(e.target.id==='cloudSync'){await cloudSyncNow()}if(e.target.id==='cloudLogout'){await cloudLogout()}if(e.target.id==='backupBtn'){await backup()}if(e.target.id==='checkUpdate'){await checkForUpdate()}const edit=e.target.closest('[data-edit-history]');if(edit){await editHistory(edit.dataset.editHistory)}const del=e.target.closest('[data-delete-history]');if(del){await deleteHistory(del.dataset.deleteHistory,del.dataset.deleteHistoryInspection)}const delRound=e.target.closest('[data-delete-round]');if(delRound){await deleteRound(delRound.dataset.deleteRound)}});

async function openInspection(id,mode='normal',roomHint=''){const x=state.schedule.find(r=>String(r.id)===String(id));if(!x)return;const p=roomProgress(x);const eligible=mode==='followup'?p.followUps:p.pending;const options=(roomHint?eligible.filter(c=>c.room===roomHint):eligible);const list=options.length?options:eligible.length?eligible:p.checks;$('#inspectionId').value=x.id;$('#dialogSchedule').innerHTML=`<strong>${esc(x.start||'--:--')} — ${esc(x.end||'--:--')}</strong><small>${esc(x.period||'')}<br>${esc(x.scheduledTeacher||'Professor não informado')}<br>${esc((x.subject||'').replace(/\n/g,' • '))}</small><div class="room-progress-note">${p.done}/${p.total} sala(s) fiscalizada(s)${p.pending.length?` • falta(m): ${p.pending.map(c=>esc(c.room)).join(', ')}`:''}${p.followUps.length?` • retorno(s): ${p.followUps.map(c=>esc(c.room)).join(', ')}`:''}</div>`;$('#fTargetRoom').innerHTML=list.map(c=>`<option value="${esc(c.room)}">${esc(c.room)}${c.followUpPending?' — RETORNO':''}</option>`).join('');$('#fTargetRoom').value=roomHint&&list.some(c=>c.room===roomHint)?roomHint:list[0]?.room||'';$('#fTargetRoom').disabled=list.length<=1;const c=list[0]||emptyRoomCheck(x.room);$('#fStatus').value=c.status||'';const savedTeachers=String(c.presentTeacher||'').split(/\s*\/\s*|\s*;\s*|\s*\|\s*|\s*\n\s*/).map(v=>v.trim()).filter(Boolean);$('#fTeacher').value=savedTeachers[0]||'';$('#extraTeachers').innerHTML='';savedTeachers.slice(1).forEach(name=>{const wrap=$('#extraTeachers');const row=document.createElement('div');row.className='extra-teacher-row';row.style.cssText='display:flex;gap:6px;align-items:end;margin-top:6px';const label=document.createElement('label');label.style.flex='1';label.textContent='Outro professor presente';const input=document.createElement('input');input.className='control fTeacherEntry';input.setAttribute('list','teacherList');input.setAttribute('autocomplete','off');input.value=name;input.placeholder='Nome do professor';label.appendChild(input);const remove=document.createElement('button');remove.type='button';remove.className='btn ghost small danger';remove.textContent='Remover';remove.addEventListener('click',()=>row.remove());row.append(label,remove);wrap.appendChild(row);});$('#fRoom').value=c.presentRoom||c.room||'';$('#fChecked').value=c.checkedTime||'';$('#fStart').value=c.realStart||'';$('#fEnd').value=c.realEnd||'';$('#fNotes').value=c.notes||'';$('#inspectionDialog').dataset.mode=mode;$('#inspectionDialog').dataset.room=roomHint||c.room||'';const manual=$('#concludeFollowupDialog');if(manual){manual.hidden=mode!=='followup';manual.dataset.scheduleId=x.id;manual.dataset.room=roomHint||c.room||'';}$('#inspectionDialog').showModal()}
function closeDialog(){$('#inspectionDialog').close()}
async function concludeFollowUp(scheduleId, room){
  const x=state.schedule.find(r=>String(r.id)===String(scheduleId));
  if(!x)return;
  const checks=roomProgress(x).checks.map(c=>({...c}));
  const idx=checks.findIndex(c=>String(c.room)===String(room));
  if(idx<0||!checks[idx].followUpPending){toast('Este retorno não está pendente.','error');return;}
  if(!confirm(`Concluir a ronda de ${room} sem registrar a chegada do professor? A ocorrência atual será mantida no histórico.`))return;
  checks[idx].followUpPending=false;
  checks[idx].followUpConcludedWithoutTeacher=true;
  checks[idx].followUpConcludedAt=new Date().toISOString();
  const complete=checks.every(c=>c.done);
  const statuses=checks.map(c=>c.status).filter(Boolean);
  const summary=statuses.length?(new Set(statuses).size===1?statuses[0]:'Fiscalização concluída'):null;
  await db.put('schedule',{...x,roomChecks:checks,followUpPending:checks.some(c=>c.followUpPending),recordStatus:complete?'Fiscalizado':'Pendente',status:complete?summary:null,updatedAt:new Date().toISOString()});
  const ins=state.inspections.filter(i=>String(i.scheduleId)===String(x.id)&&normRoomForMatch(i.presentRoom||i.plannedRoom||'')===normRoomForMatch(room));
  for(const item of ins){await db.put('inspections',{...item,followUpPending:false,followUpConcludedWithoutTeacher:true,updatedAt:new Date().toISOString()});}
  await reload();render();toast('Ronda concluída. A ocorrência foi mantida como registrada.');
}

async function saveInspection(e){e.preventDefault();const id=$('#inspectionId').value;const x=state.schedule.find(r=>String(r.id)===String(id));if(!x)return;const dlg=$('#inspectionDialog');const mode=dlg.dataset.mode||'normal';const room=$('#fTargetRoom').value;const p=roomProgress(x);const checks=p.checks.map(c=>({...c}));const idx=checks.findIndex(c=>c.room===room);if(idx<0){toast('Sala não encontrada.','error');return;}const previous=checks[idx];let status=$('#fStatus').value;const teacherNames=uniqueTeacherNames([...document.querySelectorAll('.fTeacherEntry')].map(el=>el.value.trim()));const selectedTeacher=teacherNames.join(' / ');if(teacherNames.includes('Professor não identificado'))status='Professor não identificado';const nowIso=new Date().toISOString();if(!status){toast('Selecione a situação da sala.','error');return;}const unidentified=status==='Professor não identificado'||teacherNames.includes('Professor não identificado');if(unidentified)status='Professor não identificado';const emptyRoom=status==='Sala vazia';const check={...previous,room,done:true,status,presentTeacher:(unidentified||emptyRoom)?'':selectedTeacher,presentRoom:$('#fRoom').value.trim()||room,checkedTime:$('#fChecked').value,realStart:$('#fStart').value,realEnd:$('#fEnd').value,notes:$('#fNotes').value.trim(),excludeFromTeacherFicha:unidentified||emptyRoom,followUpPending:status==='Atraso'&&!unidentified&&!emptyRoom&&!($('#fTeacher').value.trim())?true:false,followUpCheckedTime:previous.followUpCheckedTime||'',followUpTeacher:previous.followUpTeacher||'',followUpNotes:previous.followUpNotes||''};if(mode==='followup'){check.followUpPending=!String(check.presentTeacher||'').trim();check.followUpCheckedTime=check.presentTeacher?($('#fChecked').value||deviceTime()):'';check.followUpTeacher=$('#fTeacher').value.trim();check.followUpNotes=$('#fNotes').value.trim();check.initialStatus=previous.initialStatus||previous.status||'Atraso';check.initialCheckedTime=previous.initialCheckedTime||previous.checkedTime||'';check.initialNotes=previous.initialNotes||previous.notes||'';}else if(status==='Atraso'){check.initialStatus='Atraso';check.initialCheckedTime=check.checkedTime;check.initialNotes=check.notes;}if(String(check.presentTeacher||'').trim()){check.followUpPending=false;check.followUpTeacher=check.followUpTeacher||check.presentTeacher;check.followUpCheckedTime=check.followUpCheckedTime||check.checkedTime||deviceTime();}if(check.excludeFromTeacherFicha){check.followUpPending=false;}checks[idx]=check;const complete=checks.every(c=>c.done);const followUps=checks.filter(c=>c.followUpPending&&!String(c.presentTeacher||'').trim()&&!String(c.followUpTeacher||'').trim()&&!c.followUpConcludedWithoutTeacher);const summaryStatuses=checks.map(c=>c.status).filter(Boolean);const summary=summaryStatuses.length?(new Set(summaryStatuses).size===1?summaryStatuses[0]:'Fiscalização concluída'):null;const updated={...x,roomChecks:checks,status:complete?summary:null,recordStatus:complete?'Fiscalizado':'Pendente',presentTeacher:complete?checks.filter(c=>!['Professor não identificado','Sala vazia'].includes(c.status)).map(c=>c.presentTeacher).filter(Boolean).join(' / '):x.presentTeacher||null,presentRoom:complete?checks.map(c=>c.presentRoom||c.room).join(' / '):x.presentRoom||null,checkedTime:complete?checks.map(c=>c.checkedTime).filter(Boolean).join(' / '):x.checkedTime||null,realStart:complete?checks.map(c=>c.realStart).filter(Boolean).join(' / '):x.realStart||null,realEnd:complete?checks.map(c=>c.realEnd).filter(Boolean).join(' / '):x.realEnd||null,notes:complete?checks.map(c=>c.notes).filter(Boolean).join(' | '):x.notes||null,followUpPending:followUps.length>0,updatedAt:nowIso};await db.put('schedule',updated);const oldIns=state.inspections.filter(i=>i.scheduleId===x.id&&String(i.presentRoom||i.plannedRoom||'')===String(room)).sort((a,b)=>String(b.createdAt||'').localeCompare(String(a.createdAt||'')))[0];const inspectionRecord={id:oldIns?.id||crypto.randomUUID(),scheduleId:x.id,date:x.date,day:x.day,scheduledTeacher:(unidentified||emptyRoom)?'':x.scheduledTeacher,presentTeacher:check.presentTeacher,excludeFromTeacherFicha:unidentified||emptyRoom,plannedRoom:room,presentRoom:check.presentRoom||room,plannedTime:`${x.start||''} – ${x.end||''}`,checkedTime:check.checkedTime,realTime:`${check.realStart||''}/${check.realEnd||''}`,status:check.status,notes:check.notes,verifiedBy:state.settings.responsible||APP_META.responsible,createdAt:oldIns?.createdAt||nowIso,updatedAt:nowIso,followUpPending:check.followUpPending,initialStatus:check.initialStatus||'',initialCheckedTime:check.initialCheckedTime||'',followUpCheckedTime:check.followUpCheckedTime||'',followUpTeacher:check.followUpTeacher||'',followUpNotes:check.followUpNotes||''};await db.put('inspections',inspectionRecord);await reload();closeDialog();state.date=x.date;state.view='ronda';render();window.scrollTo({top:0,behavior:'smooth'});if(!complete){const left=checks.filter(c=>!c.done);toast(`Sala ${room} salva. Ainda falta ${left.length} sala(s): ${left.map(c=>c.room).join(', ')}.`);}else if(followUps.length){toast(`Ronda concluída. ${followUps.length} retorno(s) ficaram pendentes para verificar a chegada.`);}else{toast('Ronda concluída. Todas as salas foram fiscalizadas e ela saiu das pendências.');}}
// Aulas manuais novas são guardadas como modelos semanais. As ocorrências
// são registros independentes por data; fiscalizar uma semana não conclui as demais.
async function ensureWeeklyOccurrences(referenceDate=todayISO()){
  const setting=await db.get('settings','weeklyLessons');
  const templates=Array.isArray(setting?.items)?setting.items:[];
  if(!templates.length)return 0;
  const current=await db.getAll('schedule');
  const deleted=await db.get('settings','deletedScheduleIds');
  const ids=new Set([...current.map(x=>String(x.id)),...(deleted?.ids||[]).map(String)]);
  const writes=[];
  const startRef=new Date(referenceDate+'T12:00:00');
  const horizon=new Date(startRef); horizon.setDate(horizon.getDate()+370);
  for(const template of templates){
    const anchor=new Date(String(template.date)+'T12:00:00');
    if(Number.isNaN(anchor.getTime()))continue;
    const cursor=new Date(anchor);
    while(cursor<=horizon){
      const date=`${cursor.getFullYear()}-${String(cursor.getMonth()+1).padStart(2,'0')}-${String(cursor.getDate()).padStart(2,'0')}`;
      const id=`${template.id}__${date}`;
      if(!ids.has(id)){
        const day=cursor.toLocaleDateString('pt-BR',{weekday:'long'}).replace(/^./,m=>m.toUpperCase());
        const occurrence={...template,id,date,day,recurrenceTemplateId:template.id,weeklyRecurring:true,
          status:null,presentTeacher:null,presentRoom:null,checkedTime:null,realStart:null,realEnd:null,
          notes:template.notes||null,recordStatus:'Pendente',followUpPending:false,
          roomChecks:splitRooms(template.room).map(r=>emptyRoomCheck(r)),createdAt:new Date().toISOString()};
        delete occurrence.isWeeklyTemplate;
        writes.push(occurrence);ids.add(id);
      }
      cursor.setDate(cursor.getDate()+7);
    }
  }
  if(writes.length)await db.bulkPut('schedule',writes);
  return writes.length;
}

function openNewClass(){
  const dlg=$('#newClassDialog');
  $('#newClassDate').value=state.date||todayISO();
  $('#newClassStart').value=''; $('#newClassEnd').value=''; $('#newClassPeriod').value=''; $('#newClassRoom').value=''; $('#newClassSubject').value=''; $('#newClassNotes').value='';
  const names=uniqueTeacherNames(state.schedule.flatMap(x=>[x.scheduledTeacher,x.presentTeacher,...(x.roomChecks||[]).map(c=>c.presentTeacher)]));
  $('#newClassTeachers').innerHTML=names.map((n,i)=>`<label class="teacher-check"><input type="checkbox" name="newTeacher" value="${esc(n)}"><span>${esc(n)}</span></label>`).join('');
  dlg.showModal();
}
function closeNewClass(){$('#newClassDialog').close()}
let savingNewClass = false;
function scheduleSignature(x){
  const norm=v=>String(v??'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[–—−]/g,'-').toLowerCase().replace(/\s+/g,' ').trim();
  const roomKey=v=>splitRooms(v).map(norm).sort().join(' + ');
  return [x.date,x.start,x.end,roomKey(x.room)].map(norm).join('|');
}
async function saveNewClass(e){
  e.preventDefault();
  if(savingNewClass) return;
  const date=$('#newClassDate').value, start=$('#newClassStart').value, end=$('#newClassEnd').value, period=$('#newClassPeriod').value.trim(), room=$('#newClassRoom').value.trim(), subject=$('#newClassSubject').value.trim(), notes=$('#newClassNotes').value.trim();
  const teachers=unique($$('[name="newTeacher"]', $('#newClassTeachers')).filter(x=>x.checked).map(x=>canonicalTeacher(x.value)));
  if(!date||!start||!end||!period||!room||!subject||!teachers.length){toast('Preencha data, horário, período, sala, disciplina e pelo menos um professor.','error');return;}
  savingNewClass=true; const submit=$('#newClassDialog button[type="submit"]'); if(submit) submit.disabled=true;
  try {
    await reload();
    const signature=scheduleSignature({date,start,end,period,room,subject});
    const existing=state.schedule.find(x=>scheduleSignature(x)===signature);
    const splitTeachers=v=>String(v||'').split(/\s*\/\s*|\s*;\s*|\s*\|\s*|\s*\n\s*/).map(canonicalTeacher).filter(Boolean);
    if(existing){
      const combined=unique([...splitTeachers(existing.scheduledTeacher),...teachers]);
      if(combined.length===splitTeachers(existing.scheduledTeacher).length){toast('Essa aula já existe com os professores selecionados. Nenhuma cópia foi criada.','error');return;}
      const subjects=unique([...(String(existing.subject||'').split(/\n+/).map(v=>v.trim()).filter(Boolean)),subject]); const periods=unique([...(String(existing.period||'').split(/\s*\/\s*/).map(v=>v.trim()).filter(Boolean)),period]);
      const updatedAt=new Date().toISOString();
      await db.put('schedule',{...existing,scheduledTeacher:combined.join(' / '),subject:subjects.join('\n'),period:periods.join(' / '),updatedAt});
      if(existing.recurrenceTemplateId){
        const weeklySetting=await db.get('settings','weeklyLessons')||{key:'weeklyLessons',items:[]};
        weeklySetting.items=(weeklySetting.items||[]).map(t=>String(t.id)===String(existing.recurrenceTemplateId)?{...t,scheduledTeacher:combined.join(' / '),subject:subjects.join('\n'),period:periods.join(' / '),updatedAt}:t);
        await db.put('settings',weeklySetting);
        const occurrences=await db.getAll('schedule');
        for(const occurrence of occurrences){
          if(String(occurrence.recurrenceTemplateId)!==String(existing.recurrenceTemplateId)||String(occurrence.date)<String(date)||String(occurrence.id)===String(existing.id)||!roundIsPending(occurrence))continue;
          await db.put('schedule',{...occurrence,scheduledTeacher:combined.join(' / '),subject:subjects.join('\n'),period:periods.join(' / '),updatedAt});
        }
      }
      await reload(); state.date=date; closeNewClass(); navigate('ronda'); toast(existing.recurrenceTemplateId?'Programação semanal atualizada; as próximas semanas foram ajustadas.':'Aula existente atualizada: professores reunidos em uma única aula.'); return;
    }
    const baseId=`WEEKLY-${Date.now()}-${Math.random().toString(36).slice(2,7)}`;
    const day=new Date(date+'T12:00:00').toLocaleDateString('pt-BR',{weekday:'long'}).replace(/^./,m=>m.toUpperCase());
    const template={id:baseId,date,day,period,scheduledTeacher:teachers.join(' / '),presentTeacher:null,room,subject,start,end,checkedTime:null,realStart:null,realEnd:null,rotation:null,status:null,verifiedBy:state.settings.responsible||APP_META.responsible,notes:notes||null,recordStatus:'Pendente',sourceSheet:'Cadastro manual — programação semanal',sourceRow:null,createdManually:true,isWeeklyTemplate:true,createdAt:new Date().toISOString(),roomChecks:splitRooms(room).map(r=>emptyRoomCheck(r))};
    const weeklySetting=await db.get('settings','weeklyLessons')||{key:'weeklyLessons',items:[]};
    weeklySetting.items=[...(weeklySetting.items||[]),template];
    await db.put('settings',weeklySetting);
    await ensureWeeklyOccurrences(date);
    await reload(); state.date=date; closeNewClass(); navigate('ronda'); toast(`Aula cadastrada permanentemente para todas as ${day.toLowerCase()}s.`);
  } finally { savingNewClass=false; if(submit) submit.disabled=false; }
}

async function editHistory(id){const x=state.schedule.find(r=>String(r.id)===String(id));if(!x){toast('Registro não encontrado.','error');return;}await openInspection(id);}
async function deleteHistory(id,inspectionId){
  const x=state.schedule.find(r=>String(r.id)===String(id));
  if(x){if(!confirm(`Excluir o histórico desta ronda em ${fmtDate(x.date)}? A aula continuará na escala como pendente.`))return;const matches=state.inspections.filter(i=>String(i.scheduleId)===String(x.id));for(const i of matches)if(i.id!=null)await db.remove('inspections',i.id);const reset={...x,status:null,presentTeacher:null,presentRoom:null,checkedTime:null,realStart:null,realEnd:null,notes:null,recordStatus:'Pendente',followUpPending:false,roomChecks:normalizeRoomChecks({...x,roomChecks:undefined}),updatedAt:new Date().toISOString()};await db.put('schedule',reset);await reload();render();toast('Histórico excluído. A ronda voltou para as pendências.');return;}
  if(inspectionId){if(!confirm('Excluir este registro do histórico?'))return;const n=Number(inspectionId);await db.remove('inspections',Number.isNaN(n)?inspectionId:n);await reload();render();toast('Registro histórico excluído.');}
}

async function saveConfig(){const responsible=$('#cfgResponsible').value.trim();await db.put('settings',{key:'app',institution:state.settings.institution||APP_META.institution,responsible});await reload();toast('Configuração salva.')}
async function backup(){const data=await db.exportDatabase();download(`fiscaliza-docente-backup-${todayISO()}.json`,JSON.stringify(data,null,2),'application/json');toast('Backup exportado.')}
async function restoreBackup(file){if(!file)return;try{const data=JSON.parse(await file.text());if(data?.importMode==='merge-schedule'){const incoming=Array.isArray(data.schedule)?data.schedule:[];if(!confirm(`Adicionar ${incoming.length} aulas à Ronda sem substituir os registros atuais? As aulas já existentes serão ignoradas.`))return;const current=await db.getAll('schedule');const ids=new Set(current.map(x=>String(x.id)));const key=x=>[x.date,x.start,x.end,String(x.room||'').trim().toLowerCase(),String(x.subject||'').replace(/\s+/g,' ').trim().toLowerCase(),String(x.scheduledTeacher||'').trim().toLowerCase()].join('|');const keys=new Set(current.map(key));const additions=incoming.filter(x=>!ids.has(String(x.id))&&!keys.has(key(x)));if(additions.length)await db.bulkPut('schedule',additions);await reload();render();toast(`${additions.length} aulas adicionadas à Ronda; os registros existentes foram preservados.`);return;}if(!confirm('Restaurar este backup substituirá os dados locais atuais. Continuar?'))return;await db.importDatabase(data);await reload();render();toast('Backup restaurado.')}catch(err){toast(err.message||'Backup inválido.','error')}}
function exportHistory(){const rows=historyRows().map(x=>({data:x.date,professor_escalado:x.scheduledTeacher||x.assignedName,professor_presente:x.presentTeacher,situacao:x.status,disciplina:String(x.subject||'').replace(/\n/g,' / '),periodo:x.period||'',sala_prevista:x.plannedRoom||x.room,sala_fiscalizada:x.presentRoom,horario_aula:x.plannedTime||[x.start,x.end].filter(Boolean).join(' - '),horario_fiscalizado:x.checkedTime,observacoes:x.notes,origem:x.source,registro_atualizado:x.updatedAt||x.createdAt}));const headers=Object.keys(rows[0]||{data:'',professor_escalado:'',professor_presente:'',situacao:'',disciplina:'',periodo:'',sala_prevista:'',sala_fiscalizada:'',horario_aula:'',horario_fiscalizado:'',observacoes:'',origem:'',registro_atualizado:''});download('historico-fiscalizacao.csv','\ufeff'+[headers.join(';'),...rows.map(r=>headers.map(k=>'"'+String(r[k]??'').replaceAll('"','""')+'"').join(';'))].join('\n'),'text/csv;charset=utf-8')}
function fmtMonth(v){return v?new Date(v+'-01T00:00:00').toLocaleDateString('pt-BR',{month:'long',year:'numeric'}):'—'}
function generateDailyPdf(){
 const day=$('#dailyReportDate')?.value||state.date;
 const rows=reportRowsForDay(day).filter(x=>x.status&&!/^pendente$/i.test(String(x.status).trim()));
 const scheduleCount=state.schedule.filter(x=>String(x.date||'')===String(day)).length;
 const presentRows=rows.filter(x=>/^presente$/i.test(String(x.status||'').trim())&&!/não identificado/i.test(String(x.status||'')));
 const occurrences=rows.filter(x=>!/^(presente)$/i.test(String(x.status||'').trim()));
 const late=rows.filter(x=>/atras/i.test(String(x.status||''))||(/presente/i.test(String(x.status||''))&&x.realStart&&x.start&&timeToMinutes(x.realStart)>timeToMinutes(x.start)));
 const counts={};rows.forEach(x=>{const k=String(x.status||'').trim()||'Sem situação';counts[k]=(counts[k]||0)+1;});
 const responsible=state.settings.responsible||APP_META.responsible||'Responsável pela fiscalização';
 const w=window.open('','_blank');if(!w){toast('O navegador bloqueou a janela do relatório. Permita pop-ups para gerar o PDF.','error');return;}
 w.document.write(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Relatório diário — ${fmtDate(day)}</title><style>
 @page{size:A4 landscape;margin:12mm}*{box-sizing:border-box}body{font:10px/1.45 Inter,Arial,sans-serif;color:#172b3e;margin:0;background:#fff}header{border-bottom:3px solid #174b70;padding:0 0 12px;margin-bottom:14px;display:flex;justify-content:space-between;align-items:flex-end;gap:20px}.brand{font-size:9px;letter-spacing:.16em;text-transform:uppercase;font-weight:800;color:#36749a;margin-bottom:5px}h1{font-size:20px;line-height:1.2;color:#123653;margin:0 0 5px;letter-spacing:-.025em}.sub{color:#64788a;font-size:10px}.meta{text-align:right;white-space:nowrap}.meta strong{display:block;font-size:13px;color:#123653}.summary{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:8px;margin:14px 0 18px}.box{border:1px solid #dbe5ec;border-radius:9px;padding:10px 12px;background:#fbfdff;min-width:0}.box strong{display:block;font-size:21px;line-height:1.2;color:#123653;margin-bottom:4px}.box span{font-size:9px;color:#64788a}.box.emphasis{background:#eef7f2;border-color:#cce6d7}.box.warning{background:#fff8e9;border-color:#f2dfb3}h2{font-size:12px;color:#123653;margin:18px 0 7px}.distribution{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:14px}.pill{display:inline-flex;align-items:center;gap:7px;padding:5px 9px;border:1px solid #dbe5ec;border-radius:999px;background:#f8fafc}.pill b{color:#123653}table{width:100%;border-collapse:collapse;table-layout:fixed}thead{display:table-header-group}th{text-align:left;background:#eaf1f6;color:#25455e;font-size:9px;text-transform:uppercase;letter-spacing:.04em}th,td{padding:6px 6px;border-bottom:1px solid #e3eaf0;vertical-align:top;overflow-wrap:anywhere;font-size:8.5px}tbody tr:nth-child(even){background:#fafcfd}tr{break-inside:avoid;page-break-inside:avoid}.status{font-weight:700;color:#174b70}.empty{padding:18px;border:1px dashed #cbd8e2;border-radius:8px;color:#64788a}.footer{margin-top:17px;padding-top:8px;border-top:1px solid #dbe5ec;color:#64788a;font-size:9px;display:flex;justify-content:space-between;gap:20px}.no-print{margin:15px 0}@media print{.no-print{display:none!important}body{-webkit-print-color-adjust:exact;print-color-adjust:exact}}@media screen{body{max-width:1200px;margin:24px auto;padding:0 22px}.no-print button{border:0;border-radius:7px;background:#174b70;color:#fff;padding:10px 16px;font-weight:700;cursor:pointer}}
 </style></head><body><header><div><div class="brand">Fiscaliza Docente · UNIG</div><h1>Relatório diário de fiscalização docente</h1><div class="sub">Medicina · Campus Nova Iguaçu · Resumo das fiscalizações registradas</div></div><div class="meta"><span class="sub">DATA DO RELATÓRIO</span><strong>${fmtDate(day)}</strong><span class="sub">Gerado em ${new Date().toLocaleString('pt-BR')}</span></div></header>
 <div class="summary"><div class="box"><strong>${scheduleCount}</strong><span>Aulas previstas na Ronda</span></div><div class="box emphasis"><strong>${presentRows.length}</strong><span>Registros com situação “Presente”</span></div><div class="box"><strong>${rows.length}</strong><span>Fiscalizações com situação registrada</span></div><div class="box warning"><strong>${late.length}</strong><span>Atrasos identificados para revisão</span></div><div class="box"><strong>${occurrences.length}</strong><span>Registros diferentes de “Presente”</span></div></div>
 <h2>Distribuição das situações</h2><div class="distribution">${Object.entries(counts).sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0],'pt-BR')).map(([k,v])=>`<span class="pill">${esc(k)} <b>${v}</b></span>`).join('')||'<span class="sub">Nenhuma situação registrada.</span>'}</div>
 <h2>Resumo completo dos registros (${rows.length})</h2>${rows.length?`<table><thead><tr><th style="width:7%">Horário da aula</th><th style="width:15%">Professor escalado</th><th style="width:15%">Professor presente</th><th style="width:19%">Disciplina / período</th><th style="width:9%">Sala prevista</th><th style="width:9%">Sala fiscalizada</th><th style="width:9%">Horário fiscal</th><th style="width:9%">Situação</th><th style="width:8%">Observação</th></tr></thead><tbody>${rows.map(x=>`<tr><td>${esc(x.start&&x.end?x.start+'–'+x.end:(x.plannedTime||'—'))}${x.realStart||x.realEnd?`<br><span class="sub">Real: ${esc(x.realStart||'—')}${x.realEnd?' – '+esc(x.realEnd):''}</span>`:''}</td><td>${esc(x.scheduledTeacher||x.assignedName||'—')}</td><td>${esc(x.presentTeacher||'—')}</td><td>${esc(x.subject||'—')}${x.period?`<br><span class="sub">${esc(x.period)}</span>`:''}</td><td>${esc(x.plannedRoom||x.room||'—')}</td><td>${esc(x.presentRoom||x.room||x.plannedRoom||'—')}</td><td>${esc(x.checkedTime||'Não informado')}</td><td class="status">${esc(x.status||'—')}</td><td>${esc(x.notes||'—')}</td></tr>`).join('')}</tbody></table>`:'<div class="empty">Não há fiscalizações com situação registrada para esta data.</div>'}
 <div class="footer"><span>Documento gerado pelo Fiscaliza Docente · Responsável: ${esc(responsible)}</span><span>Os indicadores refletem as fiscalizações registradas para a data selecionada.</span></div><div class="no-print"><button onclick="window.print()">Imprimir / Salvar como PDF</button></div></body></html>`);
 w.document.close();setTimeout(()=>w.print(),450);
}
function generateMonthlyPdf(){
 const month=$('#reportMonth')?.value||state.date.slice(0,7);const rows=reportRowsForMonth(month);const counts={};rows.forEach(x=>{const k=String(x.status||'Sem situação').trim()||'Sem situação';counts[k]=(counts[k]||0)+1;});
 const teacherNames=unique(rows.filter(x=>!['Professor não identificado','Sala vazia'].includes(x.status)).map(x=>x.scheduledTeacher||x.presentTeacher).filter(Boolean));
 const responsible=state.settings.responsible||APP_META.responsible||'Responsável pela fiscalização';
 const w=window.open('','_blank');if(!w){toast('O navegador bloqueou a janela do relatório. Permita pop-ups para gerar o PDF.','error');return;}
 const cardRows=rows.map((x,i)=>`<article class="record-card"><div class="record-head"><div><span class="record-number">REGISTRO ${String(i+1).padStart(2,'0')}</span><h2>${esc(x.subject||'Disciplina não informada')}</h2><p>${esc(fmtDate(x.date))}${x.day?' · '+esc(x.day):''} · ${esc(x.period||'Período não informado')}</p></div><span class="status">${esc(x.status||'Sem situação')}</span></div><div class="fields"><div><span>Horário da aula</span><strong>${esc(x.start&&x.end?x.start+'–'+x.end:(x.plannedTime||'—'))}</strong>${x.realStart||x.realEnd?`<small>Horário real: ${esc(x.realStart||'—')}${x.realEnd?'–'+esc(x.realEnd):''}</small>`:''}</div><div><span>Horário fiscal</span><strong>${esc(x.checkedTime||'Não informado')}</strong></div><div><span>Professor escalado</span><strong>${esc(x.scheduledTeacher||x.assignedName||'—')}</strong></div><div><span>Professor presente</span><strong>${esc(x.presentTeacher||'—')}</strong></div><div><span>Sala prevista</span><strong>${esc(x.plannedRoom||x.room||'—')}</strong></div><div><span>Sala fiscalizada</span><strong>${esc(x.presentRoom||x.room||x.plannedRoom||'—')}</strong></div></div><div class="notes"><span>Observações</span><p>${esc(x.notes||'Nenhuma observação registrada.')}</p></div></article>`).join('');
 w.document.write(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Relatório mensal — ${esc(fmtMonth(month))}</title><style>
 @page{size:A4 portrait;margin:12mm}*{box-sizing:border-box}body{font:9px/1.35 Arial,Helvetica,sans-serif;color:#1b2d3c;margin:0;background:#fff}header{display:flex;justify-content:space-between;align-items:flex-end;gap:18px;padding:0 0 10px;border-bottom:3px solid #174b70;margin-bottom:12px}.brand{font-size:8px;letter-spacing:.16em;text-transform:uppercase;font-weight:800;color:#36749a;margin-bottom:4px}h1{font-size:19px;line-height:1.15;color:#123653;margin:0 0 4px}.sub,.muted{color:#637789;font-size:8px}.meta{text-align:right;white-space:nowrap}.meta strong{display:block;font-size:12px;color:#123653}.summary{display:grid;grid-template-columns:repeat(4,1fr);gap:7px;margin:11px 0}.box{border:1px solid #d9e3eb;border-radius:6px;padding:8px 10px;background:#f8fbfd}.box strong{display:block;font-size:18px;color:#123653;margin-bottom:2px}.box span{font-size:8px;color:#637789}.section-title{font-size:11px;color:#123653;margin:13px 0 6px}.distribution{display:flex;flex-wrap:wrap;gap:5px;margin-bottom:10px}.pill{border:1px solid #d9e3eb;border-radius:4px;padding:4px 7px;background:#f8fafc}.pill b{margin-left:5px;color:#123653}.record-list{display:grid;grid-template-columns:1fr;gap:9px}.record-card{border:1px solid #d7e2ea;border-radius:9px;padding:11px 12px;background:#fff;break-inside:avoid;page-break-inside:avoid;margin:0 0 9px}.record-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;border-bottom:1px solid #e5edf2;padding-bottom:8px;margin-bottom:8px}.record-number{font-size:7px;letter-spacing:.12em;font-weight:800;color:#36749a}.record-head h2{font-size:12px;color:#123653;margin:3px 0}.record-head p{font-size:8px;color:#637789;margin:0}.status{display:inline-block;flex:none;border:1px solid #cad9e5;border-radius:99px;padding:4px 7px;background:#f2f7fa;color:#174b70;font-weight:700;font-size:8px}.fields{display:grid;grid-template-columns:1fr 1fr 1fr;gap:9px 12px}.fields>div{min-width:0}.fields span,.notes>span{display:block;text-transform:uppercase;letter-spacing:.04em;color:#637789;font-size:7px;font-weight:700;margin-bottom:3px}.fields strong{display:block;font-size:9px;color:#1b2d3c;overflow-wrap:anywhere}.fields small{display:block;font-size:7px;color:#637789;margin-top:3px}.notes{border-top:1px solid #e5edf2;margin-top:9px;padding-top:7px}.notes p{font-size:8px;line-height:1.4;margin:3px 0 0;white-space:pre-wrap;overflow-wrap:anywhere}.footer{margin-top:12px;padding-top:7px;border-top:1px solid #d9e3eb;color:#637789;font-size:8px;display:flex;justify-content:space-between;gap:16px}.empty{padding:16px;border:1px dashed #cbd8e2;color:#637789}.no-print{margin:14px 0}@media print{.no-print{display:none!important}body{-webkit-print-color-adjust:exact;print-color-adjust:exact}}@media screen{body{max-width:1400px;margin:20px auto;padding:0 18px}.no-print button{border:0;border-radius:6px;background:#174b70;color:white;padding:9px 14px;font-weight:700;cursor:pointer}}
 </style></head><body><header><div><div class="brand">Fiscaliza Docente · UNIG</div><h1>Relatório mensal de fiscalizações</h1><div class="sub">Resumo consolidado e detalhamento completo — todas as situações, inclusive Presente</div></div><div class="meta"><span class="sub">PERÍODO</span><strong>${esc(fmtMonth(month))}</strong><span class="sub">Gerado em ${new Date().toLocaleString('pt-BR')}</span></div></header>
 <div class="summary"><div class="box"><strong>${rows.length}</strong><span>Total de registros fiscalizados</span></div><div class="box"><strong>${teacherNames.length}</strong><span>Docentes identificados</span></div><div class="box"><strong>${Object.keys(counts).length}</strong><span>Situações diferentes</span></div><div class="box"><strong>${(counts['Professor não identificado']||0)+(counts['Sala vazia']||0)}</strong><span>Sem docente identificado / sala vazia</span></div></div>
 <h2 class="section-title">Resumo de registros por situação</h2><div class="distribution">${Object.entries(counts).sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0],'pt-BR')).map(([k,v])=>`<span class="pill">${esc(k)} <b>${v}</b></span>`).join('')||'<span class="muted">Nenhum registro no período.</span>'}</div>
 <h2 class="section-title">Detalhamento completo (${rows.length} registros)</h2>${rows.length?`<div class="record-list">${cardRows}</div>`:'<div class="empty">Nenhuma fiscalização registrada no período selecionado.</div>'}
 <div class="footer"><span>Fiscaliza Docente · Responsável: ${esc(responsible)}</span><span>${rows.length} registro(s) detalhado(s). Os totais acima são calculados a partir da mesma lista exibida na tabela.</span></div><div class="no-print"><button onclick="window.print()">Imprimir / Salvar como PDF</button></div></body></html>`);
 w.document.close();setTimeout(()=>w.print(),450);
}
async function checkForUpdate(){try{if(!('serviceWorker' in navigator)){toast('Atualização automática não está disponível neste navegador.','error');return;}const reg=await navigator.serviceWorker.getRegistration();if(!reg){toast('Service Worker ainda não está ativo. Reabra o aplicativo e tente novamente.','error');return;}toast('Verificando atualização...');await reg.update();await new Promise(r=>setTimeout(r,500));if(reg.waiting){reg.waiting.postMessage({type:'SKIP_WAITING'});toast('Atualização encontrada. Recarregando...');setTimeout(()=>location.reload(),900);return;}toast('Você já está usando a versão mais recente.')}catch(err){console.error(err);toast('Não foi possível verificar a atualização.','error')}}
function exportCSV(){const month=$('#reportMonth')?.value||state.date.slice(0,7);const rows=reportRowsForMonth(month);const head='data;dia;horario_aula;horario_fiscal;horario_real_inicio;horario_real_fim;periodo;sala_prevista;sala_fiscalizada;professor_escalado;professor_presente;disciplina;situacao;observacoes';const body=rows.map(x=>[x.date,x.day||(x.date?new Date(x.date+'T12:00:00').toLocaleDateString('pt-BR',{weekday:'long'}):''),x.start&&x.end?x.start+' - '+x.end:(x.plannedTime||''),x.checkedTime,x.realStart,x.realEnd,x.period,x.plannedRoom||x.room,x.presentRoom||x.room||x.plannedRoom,x.scheduledTeacher||x.assignedName,x.presentTeacher,x.subject,x.status,x.notes].map(v=>'"'+String(v??'').replaceAll('"','""')+'"').join(';')).join('\n');download(`relatorio-${month}.csv`,'\ufeff'+head+'\n'+body,'text/csv;charset=utf-8')}
function download(name,text,type){const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([text],{type}));a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),500)}
function toast(msg,type='success'){const el=document.createElement('div');el.className='toast '+(type==='error'?'error':'');el.textContent=msg;$('#toastHost').appendChild(el);setTimeout(()=>el.remove(),3200)}

async function updateCloudStatus(){const el=$('#cloudStatus');const fields=$('#cloudLoginFields');if(!el)return;const info=cloud.sessionInfo();if(info){el.textContent=`Conectado como ${info.email}. Dados locais permanecem disponíveis.`;if(fields)fields.style.display='none';}else{el.textContent='Não conectado. Entre com o usuário criado em Supabase → Authentication → Users.';if(fields)fields.style.display='block';}}
async function cloudLogin(){const email=$('#cloudEmail')?.value.trim(),password=$('#cloudPassword')?.value;if(!email||!password){toast('Informe e-mail e senha do usuário Supabase.','error');return;}const btn=$('#cloudLogin');if(btn)btn.disabled=true;try{await cloud.signIn(email,password);if($('#cloudPassword'))$('#cloudPassword').value='';await updateCloudStatus();toast('Login realizado. Agora você pode sincronizar.');}catch(err){console.error(err);toast(`Falha no login: ${err.message}`,'error');}finally{if(btn)btn.disabled=false;}}
async function cloudSyncNow(){const btn=$('#cloudSync');if(btn)btn.disabled=true;try{toast('Sincronizando registros com a nuvem...');const result=await cloud.syncDatabase(db);await reload();render();toast(`Sincronização concluída: ${result.uploaded} enviados e ${result.downloaded} recuperados.`);await updateCloudStatus();}catch(err){console.error(err);toast(`Sincronização não concluída: ${err.message}`,'error');}finally{if(btn)btn.disabled=false;}}
async function cloudLogout(){await cloud.signOut();await updateCloudStatus();toast('Sessão do Supabase encerrada neste dispositivo.');}
