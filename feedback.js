(() => {
  'use strict';
  const config=window.BASAR_CONFIG;
  const $=id=>document.getElementById(id);
  if(!config?.supabaseUrl||!config?.supabasePublishableKey||!window.supabase?.createClient){$('loading').classList.add('hidden');$('pageError').textContent='Die Umfrage kann gerade nicht geladen werden.';$('pageError').classList.remove('hidden');return;}
  const supabase=window.supabase.createClient(config.supabaseUrl,config.supabasePublishableKey);
  const token=new URLSearchParams(location.search).get('t')||'';
  let questions=[];
  const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const showPageError=msg=>{$('loading').classList.add('hidden');$('surveyView').classList.add('hidden');$('pageError').textContent=msg;$('pageError').classList.remove('hidden');};
  const formatDate=v=>{if(!v)return'';return new Intl.DateTimeFormat('de-DE',{day:'2-digit',month:'long',year:'numeric'}).format(new Date(`${v}T12:00:00`));};

  function renderQuestion(q,index){
    const wrap=document.createElement('section');wrap.className='question';
    const title=document.createElement('label');title.className='q-title';title.textContent=`${index+1}. ${q.label||'Frage'}`;wrap.appendChild(title);
    const name=`q_${q.id}`;
    if(q.type==='rating'){
      const box=document.createElement('div');box.className='rating';
      for(let i=1;i<=5;i++){const lab=document.createElement('label');const input=document.createElement('input');input.type='radio';input.name=name;input.value=String(i);const span=document.createElement('span');span.textContent=String(i);lab.append(input,span);box.appendChild(lab);}wrap.appendChild(box);
      const hint=document.createElement('div');hint.className='small';hint.textContent='1 = eher schlecht · 5 = sehr gut';wrap.appendChild(hint);
    }else if(q.type==='choice'){
      const box=document.createElement('div');box.className='choice';for(const option of (q.options||['Ja','Vielleicht','Nein'])){const lab=document.createElement('label');const input=document.createElement('input');input.type='radio';input.name=name;input.value=option;const span=document.createElement('span');span.textContent=option;lab.append(input,span);box.appendChild(lab);}wrap.appendChild(box);
    }else{
      const ta=document.createElement('textarea');ta.name=name;ta.maxLength=4000;ta.placeholder='Deine Antwort (optional)';wrap.appendChild(ta);
    }
    return wrap;
  }

  function collectAnswers(){
    const out={};
    for(const q of questions){const name=`q_${q.id}`;if(q.type==='text'){const el=document.querySelector(`[name="${CSS.escape(name)}"]`);const v=String(el?.value||'').trim();if(v)out[q.id]=v;}else{const el=document.querySelector(`[name="${CSS.escape(name)}"]:checked`);if(el)out[q.id]=q.type==='rating'?Number(el.value):el.value;}}
    return out;
  }

  async function load(){
    if(!uuid.test(token))return showPageError('Dieser Feedback-Link ist ungültig.');
    const {data,error}=await supabase.rpc('get_feedback_form',{p_token:token});
    if(error)return showPageError(error.message||'Die Umfrage konnte nicht geladen werden.');
    if(data?.error)return showPageError(data.error);
    if(data?.already_responded){$('loading').classList.add('hidden');$('successView').classList.remove('hidden');return;}
    questions=(Array.isArray(data?.survey?.questions)?data.survey.questions:[]).filter(q=>q?.enabled!==false&&q?.id&&q?.label);
    if(!questions.length)return showPageError('Für diese Umfrage sind keine Fragen hinterlegt.');
    $('basarName').textContent=data?.basar?.name||'Feedback zum Basar';
    $('basarMeta').textContent=[formatDate(data?.basar?.date),data?.basar?.ort].filter(Boolean).join(' · ');
    $('surveyIntro').textContent=data?.survey?.intro||'';
    $('privacyNote').textContent=data?.survey?.anonymous
      ? 'Deine Antworten werden dem Veranstalter anonym angezeigt. Der persönliche Link wird nur verwendet, um Mehrfachantworten zu verhindern.'
      : 'Der Veranstalter hat diese Umfrage als nicht anonym eingestellt. Deine Antwort kann deiner Buchung zugeordnet angezeigt werden.';
    const box=$('questions');box.innerHTML='';questions.forEach((q,i)=>box.appendChild(renderQuestion(q,i)));
    $('loading').classList.add('hidden');$('surveyView').classList.remove('hidden');
  }

  $('feedbackForm').addEventListener('submit',async e=>{
    e.preventDefault();$('formError').classList.add('hidden');
    const answers=collectAnswers();if(!Object.keys(answers).length){$('formError').textContent='Bitte beantworte mindestens eine Frage.';$('formError').classList.remove('hidden');return;}
    const button=$('submitButton');button.disabled=true;button.textContent='Feedback wird gespeichert …';
    try{const {data,error}=await supabase.rpc('submit_feedback',{p_token:token,p_answers:answers});if(error)throw error;if(!data?.ok)throw new Error('Das Feedback konnte nicht gespeichert werden.');$('surveyView').classList.add('hidden');$('successView').classList.remove('hidden');}
    catch(error){$('formError').textContent=error?.message||'Das Feedback konnte nicht gespeichert werden.';$('formError').classList.remove('hidden');button.disabled=false;button.textContent='Feedback absenden';}
  });

  load().catch(e=>showPageError(e?.message||'Die Umfrage konnte nicht geladen werden.'));
})();
