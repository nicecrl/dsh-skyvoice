window.__ModuleLoader__.load({
  id:'dsh-skyvoice',
  factory(require){
    const React=require('react')
    const {useEffect,useState,useRef,createElement:h}=React
    const key='dsh-skyvoice.preferences.v1'
    const defaults={left:false,seconds:8,silence:0.8,opacity:88,voiceApproval:true,sessionPhrase:'full'}
    function preferences(){
      try{return {...defaults,...JSON.parse(localStorage.getItem(key)||'{}')}}catch{return defaults}
    }
    async function request(action,body={},signal){
      const headers={'x-skyvoice':'1'}
      if(action)headers['content-type']='application/json'
      const response=await fetch('/dsh-skyvoice',{headers,cache:'no-store',method:action?'POST':'GET',
        body:action?JSON.stringify({...body,action}):undefined,signal:signal??AbortSignal.timeout(15000)})
      const result=await response.json()
      if(!response.ok)throw Error(result.error||'请确认插件已加载。')
      return result
    }
    // Native Computer Use uses a blocking question, not approval/asked.
    // Never infer approval intent from free-form text or select remembered grants.
    function nativeQuestion(item){
      if(item?.kind!=='question'||item.questions?.length!==1||item.callId!=null||item.review!=null)return
      const q=item.questions[0], intent=q?.intent
      if(intent?.kind!=='approval'||q.multiSelect===true)return
      const app=q.id==='cua-app-access'?intent.subject?.name:undefined
      const input=q.id==='cua-system-input'
      if(!input&&typeof app!=='string')return
      const options=q.options?.map(o=>o.label)??[]
      const known=input?q.question==='Allow the agent to directly control your keyboard and mouse?':
        app.length>0&&app.length<=28&&!/[\p{Cc}\p{Cf}]/u.test(app)&&
        q.question==='Allow computer use to launch if needed, read, capture, and control '+app+'?'
      const supported=known&&intent.approve==='Allow for this session'&&intent.reject==='Deny'&&
        options.includes(intent.approve)&&options.includes(intent.reject)
      return {q,app,supported}
    }
    function watchApprovals(store){
      const watches=new Map()
      function remove(id,w){
        watches.delete(id)
        w.controller.abort()
        if(w.mirrored)void request('removeQuestion',{id,ticket:w.ticket}).catch(()=>{})
      }
      async function wait(id,w){
        const {item,controller,ticket,native}=w
        const live=()=>!controller.signal.aborted&&store.getSnapshot().get(id)===item&&
          (native?item.hasWaterfall?.()===true&&!item.snapshot?.().closed:item.answerable===true)
        const sole=()=>item.liveKeys?.().length===1
        try{
          const state=await request()
          if(!live()||state.id!==id)return
          if(native){
            const shown=await request('mirrorQuestion',{id,ticket,kind:native.q.id,app:native.app?.slice(0,64),
              supported:native.supported&&sole()})
            if(!shown.mirrored)return
            w.mirrored=true
            if(!live()){
              void request('removeQuestion',{id,ticket}).catch(()=>{})
              return
            }
            if(!native.supported||!sole())return
          }
          if(!state.voiceApproval||state.muted||state.standby)return
          const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(34000)])
          const reply=await request('waitSpeech',{id,ticket,tool:native?native.q.id:item.toolName,callId:item.callId},signal)
          if(!live()||signal.aborted||reply.ticket!==ticket||!Number.isFinite(reply.at)||
             Math.abs(Date.now()-reply.at)>2500)return
          if(native){
            const now=nativeQuestion(item)
            if(!now?.supported||now.q!==native.q||now.app!==native.app||!sole()||
               !['allowed-session','rejected'].includes(reply.outcome))return
            const label=reply.outcome==='allowed-session'?'Allow for this session':'Deny'
            await item.answer({answers:[{id:now.q.id,selected:[label]}]})
          }else if(['allowed-once','rejected'].includes(reply.outcome))await item.answer(reply.outcome)
        }catch{/* Manual DSH controls remain available. Never replay a decision. */}
      }
      function sync(){
        const map=store.getSnapshot()
        for(const [id,w] of watches)if(map.get(id)!==w.item)remove(id,w)
        for(const [id,item] of map){
          const native=nativeQuestion(item)
          if(watches.has(id)||(!native&&item?.kind!=='approval')||item.sessionId!==id||typeof item.answer!=='function')continue
          const w={item,native,controller:new AbortController(),ticket:crypto.getRandomValues(new Uint32Array(4)).join('-')}
          watches.set(id,w)
          void wait(id,w)
        }
      }
      const off=store.subscribe(sync)
      sync()
      return ()=>{off();for(const [id,w] of watches)remove(id,w)}
    }
    const bare={font:'inherit',cursor:'pointer',border:0,background:'transparent',color:'inherit',padding:0,display:'inline-flex',alignItems:'center',justifyContent:'center'}
    const line={display:'flex',alignItems:'center',justifyContent:'space-between',gap:12}
    const small={fontSize:13,color:'#536277',lineHeight:1.6}
    function wave(){
      return h('svg',{width:18,height:18,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeLinecap:'round',strokeWidth:2.1,'aria-hidden':true},
        h('path',{d:'M3 9v6M7.5 5v14M12 2v20M16.5 7v10M21 9v6'}))
    }
    function Button({sessionId}){
      const dialog=useRef(null),seq=useRef(0)
      const [prefs,setPrefs]=useState(preferences)
      const [state,setState]=useState({on:false})
      const [err,showErr]=useState('')
      const [waiting,wait]=useState(false)
      const own=state.on&&state.id===sessionId
      const open=()=>{if(dialog.current&&!dialog.current.open)dialog.current.showModal()}
      const shut=()=>dialog.current?.close()
      useEffect(()=>{
        let alive=true
        async function check(){
          const version=seq.current
          try{
            const data=await request()
            if(alive&&seq.current===version){
              setState(prev=>JSON.stringify(prev)===JSON.stringify(data)?prev:data)
            }
          }catch{if(alive&&seq.current===version)setState({on:false,error:'无法连接 SkyVoice，请检查桌面插件并重启 DSH。'})}
        }
        check()
        const timer=setInterval(check,1800)
        return ()=>{alive=false;clearInterval(timer)}
      },[sessionId])
      async function act(action){
        if(waiting)return
        seq.current++
        wait(true);showErr('')
        try{
          const data=await request(action,{...prefs,id:action==='start'?sessionId:state.id})
          seq.current++
          setState(data)
          if(data.error){showErr(data.error);open();return}
          if(action==='start'){
            const next={...prefs,confirmed:true,approvalNotice:true,sessionNotice:true}
            setPrefs(next)
            try{localStorage.setItem(key,JSON.stringify(next))}catch{}
          }
          shut()
        }catch(e){showErr(e.message||'操作失败');open()}
        finally{wait(false)}
      }
      function pick(label,field,choices){
        return h('label',{style:{...line,fontSize:14,minHeight:34}},label,
          h('select',{style:{font:'inherit',color:'#23334a',background:'#f6f8fc',padding:'4px 10px',borderRadius:7,border:'1px solid #dee5ed'},
            value:String(prefs[field]),onChange:e=>setPrefs({...prefs,[field]:choices[e.target.selectedIndex][0]})},
            choices.map(([v,t])=>h('option',{key:String(v),value:String(v)},t))))
      }
      function action(label,command,color='#1864de'){
        return h('button',{type:'button',disabled:waiting,style:{...bare,color:'#fff',fontSize:13,fontWeight:600,background:color,borderRadius:9,padding:'9px 13px',opacity:waiting?0.6:1},onClick:()=>act(command)},label)
      }
      const color=state.error?'#d34b37':state.on?(state.muted||state.standby?'#c38112':'#0b9c76'):'currentColor'
      const tip=state.on?'SkyVoice · '+state.state+' · 会话 '+state.id.slice(-6):'SkyVoice · 连续语音，停顿后自动发送'
      const msg=err||state.error
      return h('span',{style:{...line,display:'inline-flex',gap:0,flexShrink:0},title:msg||tip},
        h('button',{type:'button','aria-label':tip,'aria-pressed':!!state.on,disabled:waiting,
          style:{...bare,gap:5,padding:'5px 3px',fontSize:13,whiteSpace:'nowrap',color},
          onClick:()=>{showErr('');if(!state.on&&prefs.confirmed&&prefs.sessionNotice&&!state.error)act('start');else if(own)act('close');else open()}},
          wave(),state.on?(own?(state.muted?'已静音':!state.capturing?'准备中':state.standby?'待机':'监听中'):'其他会话'):'语音模式'),
        h('button',{type:'button','aria-label':'SkyVoice 设置',onClick:()=>{showErr('');open()},style:{...bare,width:18,height:28,color}},
          h('svg',{width:12,height:12,viewBox:'0 0 12 12'},h('path',{d:'M2 4l4 4 4-4',stroke:'currentColor',strokeWidth:1.4,fill:'none'}))),
        h('dialog',{ref:dialog,'aria-label':'SkyVoice 连续语音',onClick:e=>{if(e.target===e.currentTarget)shut()},
          style:{padding:0,margin:'auto',border:'1px solid #dfe6ee',borderRadius:18,background:'#fff',color:'#182638',boxShadow:'0 16px 64px #101b3538',width:'min(404px,92vw)',whiteSpace:'normal',textAlign:'left',maxHeight:'90vh',overflow:'auto'}},
          h('div',{style:{display:'grid',gap:13,padding:22}},
            h('div',{style:line},h('strong',{style:{display:'flex',alignItems:'center',gap:10,fontSize:18}},wave(),'SkyVoice'),
              h('button',{type:'button','aria-label':'关闭设置',onClick:shut,style:{...bare,fontSize:23,color:'#67778b'}},'×')),
            h('div',{style:{...small,background:'#f1f6fb',borderRadius:10,padding:12}},
              state.on?'会话 '+state.id.slice(-6)+' · '+state.state+(own?'':'。语音仍绑定原会话。'):
              '当前会话 '+(sessionId?.slice(-6)||'未建立')+' · 使用 Windows 默认麦克风。音频在本机识别，每句话会自动发送给该会话的模型，可能触发电脑操作。'),
            !state.on&&h(React.Fragment,null,
              pick('语音审批','voiceApproval',[[true,'开启'],[false,'仅手动审批']]),
              prefs.voiceApproval&&pick('电脑控制授权口令','sessionPhrase',[['full','允许控制'],['short','允许（短口令）'],['manual','仅手动审批']]),
              prefs.voiceApproval&&h('div',{style:{...small,color:'#965500'}},'单次审批说「允许」或「拒绝」。电脑控制授权在整个会话有效，按字幕提示在 30 秒内单独说口令。没有声纹验证，游戏声音可能触发，请戴耳机。'),
              pick('停顿多久发送','silence',[[0.6,'0.6 秒'],[0.8,'0.8 秒'],[1.2,'1.2 秒'],[1.6,'1.6 秒']]),
              pick('字幕位置','left',[[false,'右上角'],[true,'左上角']]),
              pick('字幕不透明度','opacity',[[72,'72%'],[88,'88%'],[96,'96%']]),
              pick('回答后收起','seconds',[[5,'5 秒'],[8,'8 秒'],[15,'15 秒']])),
            h('div',{style:small},
              h('div',null,'按住 Ctrl + Alt 拖动字幕，右键恢复默认位置'),
              h('div',null,'Ctrl + Alt + F8　关闭 / 恢复麦克风'),
              h('div',null,'Ctrl + Alt + F9　退出语音模式并请求停止任务'),
              h('div',{style:{marginTop:6}},'说「暂停监听」进入本地口令待机，仍会收音。说「继续监听」恢复发送。建议使用耳机。')),
            msg&&h('div',{role:'alert',style:{...small,color:'#ae3828'}},msg),
            h('div',{style:{...line,justifyContent:'flex-end',gap:8,flexWrap:'wrap'}},
              state.on?h(React.Fragment,null,action(state.muted?'恢复收音':'静音',state.muted?'resume':'mute','#485a75'),action('关闭语音','close'),action('紧急停止','emergency','#b33c30')):
              action('开始监听并自动发送','start')))))
    }
    return {
      inject:['slots','locale','uiSession'],
      apply(ctx){
        ctx.effect(()=>watchApprovals(ctx.uiSession.pendingInteractions),'SkyVoice approvals')
        ctx.effect(()=>ctx.locale.register('skyvoice',{zh:{label:'语音模式'},en:{label:'SkyVoice'}}),'SkyVoice labels')
        const t=ctx.locale.bind('skyvoice')
        ctx.slots.inject('conversation.input.right',()=>ctx.slots.register({
          name:'conversation.input.right',locale:'skyvoice',id:'skyvoice',order:60,label:()=>t('label'),inject:()=>({})
        },Button))
      }
    }
  }
})
