import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import os from 'node:os'

const folder = path.dirname(fileURLToPath(import.meta.url))
const endpoint = '/dsh-skyvoice'
export const inject = ['webServer','sessionController']

function tidy(text) {
  return String(text || '').replace(/<\|[^|]{0,48}\|>/g,'').replace(/[\u0000-\u001f]+/g,' ').trim()
}
function command(text) {
  return text.toLowerCase().replace(/[\s\p{P}]/gu,'')
}
// Only show the user-facing rationale. Never forward tool arguments or approval IDs.
function caption(value,limit){
  if(typeof value!=='string')return ''
  const line=value.replace(/[\p{Cc}\p{Cf}\s]+/gu,' ').trim()
  const chars=Array.from(line)
  return chars.length>limit?chars.slice(0,limit-1).join('')+'…':line
}
function send(child,line) {
  if (!child?.stdin?.writable || child.stdin.destroyed) return false
  // A false write result means the data was accepted but is buffered.
  child.stdin.write(line+'\n')
  return true
}
function childProcess(file,args,env,onLine,onFailure) {
  const child = spawn(file,args,{cwd:folder,windowsHide:true,stdio:['pipe','pipe','ignore'],env})
  child.stdin.on('error',onFailure)
  child.once('error',onFailure)
  child.once('close',onFailure)
  const reader = createInterface({input:child.stdout,crlfDelay:Infinity})
  reader.on('line',line=>{try{onLine(line)}catch{onFailure()}})
  return child
}
function retire(child,quit) {
  if(!child)return
  if (child.stdin.writable) child.stdin.end(quit?'quit\n':'')
  const timer=setTimeout(()=>{if(child.exitCode===null)child.kill()},1400)
  timer.unref()
}
function environment() {
  const safe={}
  for(const [key,val] of Object.entries(process.env)){
    if (/^(systemroot|windir|temp|tmp|localappdata|appdata|userprofile|homedrive|homepath|programfiles|programdata|path|systemdrive|commonprogramfiles|number_of_processors|processor_architecture|comspec)$/i.test(key))safe[key]=val
  }
  return safe
}

export class VoiceSession {
  constructor(controller, id, options, closed) {
    this.api=controller
    this.id=id
    this.opts=options
    this.closed=closed
    this.abort=new AbortController()
    this.signal=this.abort.signal
    this.stage='准备中'
    this.question=''
    this.reply=''
    this.epoch=0
    this.context='上下文 —'
    this.approvals=new Map()
    this.genericApproval=false
    this.approvalRevision=0
    this.voiceDecision=null
    this.capturing=false
    this.standby=false
    this.busy=false
    this.interrupted=false
    this.voiceState=''
    this.notice=''
    this.attempt=null
    this.waiting=false
    this.muted=false
  }
  get state(){
    if(this.muted)return '麦克风已关闭'
    if(!this.capturing)return this.stage
    if(this.standby)return '待机 · 仍在收音'
    return this.voiceState||this.notice||(this.busy||this.waiting?'处理中 · 监听中':'正在聆听')
  }
  draw(immediate=false){
    if(this.signal.aborted||!this.hud)return
    const flush=()=>{
      this.paint=null
      if(this.signal.aborted)return
      send(this.hud,JSON.stringify({state:this.state,context:this.context,approval:this.approval,
        standby:this.standby,muted:this.muted,question:this.question.slice(-180),
        reply:this.reply.slice(-480),code:this.id.slice(-6),busy:this.busy||this.waiting,
        seconds:this.opts.seconds,left:this.opts.left,opacity:this.opts.opacity??88}))
    }
    if(immediate){clearTimeout(this.paint);flush()}
    else if(!this.paint)this.paint=setTimeout(flush,75)
  }
  async open(){
    this.trackContext().catch(()=>{})
    const follow=this.api.follow({address:{kind:'session',sessionId:this.id},assistantStream:true,maxMessages:1},this.signal)
    const it=follow[Symbol.asyncIterator]()
    const first=await it.next()
    if(first.done||first.value?.type!=='snapshot'||this.signal.aborted)throw Error('snapshot')
    this.pressure(first.value.projections?.values?.contextPressure)
    const boundary=first.value.projections?.values?.turnBoundary
    const b=boundary?.val??boundary
    this.busy=b?.openTurnStartSeq!=null || !!first.value.assistantStream?.activeAttempt
    this.restoreApprovals(first.value)
    this.watch(it).catch(()=>this.close('会话连接已断开，监听已关闭。'))
    const env=environment()
    const runtime=process.versions.electron?process.execPath:path.join(process.env.LOCALAPPDATA,'Programs','DeepSeek Harness','DeepSeek Harness.exe')
    const models=path.join(os.homedir(),'.dsh','speech-to-text','sensevoice','models')
    this.hud=childProcess(path.join(folder,'SkyVoice.exe'),['--pipe'],env,
      line=>this.nativeLine(line),()=>this.close('字幕窗已退出，监听已关闭。'))
    this.worker=childProcess(runtime,[path.join(folder,'recognizer.cjs'),models,String(this.opts.silence)],
      {...env,ELECTRON_RUN_AS_NODE:'1'},line=>this.recognized(JSON.parse(line)),
      ()=>this.close('本地识别程序已退出，请检查 DSH 语音模型。'))
    this.pulse=setInterval(()=>send(this.hud,'pulse'),3500)
    this.timeout=setTimeout(()=>this.close('启动超时，请检查麦克风和本地语音模型。'),25000)
    this.draw(true)
  }
  async watch(it){
    try{
      while(!this.signal.aborted){
        const item=await it.next()
        if(item.done)break
        this.packet(item.value)
      }
    }finally{
      this.close('会话已结束，监听已关闭。')
      await it.return?.()
    }
  }
  async trackContext(){
    for await(const p of this.api.observeProjections({sessionId:this.id},this.signal)){
      if(this.signal.aborted)return
      if(p.type==='projection')this.packet(p)
    }
  }
  pressure(cell){
    const x=cell?.val??cell
    const used=x?.projectedTokens??x?.pressureTokens
    this.context='上下文 '+(Number.isFinite(used)&&x.contextWindow>0?Math.round(100*used/x.contextWindow)+'%':'—')
  }
  get approval(){
    const first=this.approvals.values().next().value
    if(first)return {tool:first.tool,reason:first.reason,count:this.approvals.size,
      ...(first.ticket?{sessionScope:true,fullPhrase:this.opts.sessionPhrase!=='short'}:{}),
      gate:this.voiceDecision?.tag||''}
    return this.genericApproval?{tool:'',reason:'',count:1}:null
  }
  // Computer Use permission cards live on the client and have no approval
  // audit pair. Mirror just the card metadata, tied to its UI lifetime.
  async mirrorQuestion(x){
    if(!['cua-system-input','cua-app-access'].includes(x.kind)||
       typeof x.ticket!=='string'||!/^[\d-]{7,48}$/.test(x.ticket))return false
    const input=x.kind==='cua-system-input'
    const app=caption(x.app,36)
    if(!input&&!app)return false
    const key='question:'+x.ticket
    let confirmed=false
    try{
      const current=await this.api.state({sessionId:this.id},this.signal)
      if(!current.pendingInput?.includes('question'))return false
      confirmed=current.pendingInput.length===1
    }catch{/* If the state reader is unavailable, show only a manual reminder. */}
    if(this.signal.aborted||this.approvals.has(key))return false
    const entry={ticket:x.ticket,name:x.kind,callId:null,tool:input?'键盘和鼠标':'应用访问',
      reason:input?'允许智能体直接控制键盘和鼠标？操作可能被打断。':'允许查看并操作「'+app+'」？',
      manual:!confirmed||!x.supported||!['short','full'].includes(this.opts.sessionPhrase)}
    this.voiceDecision?.finish()
    this.approvals.set(key,entry)
    this.approvalRevision++
    this.draw(true)
    return true
  }
  removeQuestion(ticket){
    const key='question:'+ticket
    if(this.approvals.get(key)?.ticket!==ticket||!this.approvals.delete(key))return
    this.voiceDecision?.finish()
    this.approvalRevision++
    this.draw(true)
  }
  // The client holds the actual DSH interaction. This waiter can only return
  // a decision from a fresh local utterance, never from a POST parameter.
  waitForSpeech(x,res,answer){
    const entry=this.approvals.values().next().value
    if(!this.opts.voiceApproval||this.approvals.size!==1||this.voiceDecision||
       !entry||entry.manual||entry.answered||!entry.tool||entry.name!==x.tool||
       (entry.ticket&&entry.ticket!==x.ticket)||
       entry.callId!==(x.callId??null)||!this.capturing||this.standby||this.muted||
       !x.ticket||typeof x.ticket!=='string'||res.destroyed)return answer(200,{})
    return new Promise(resolve=>{
      const gate={tag:randomUUID(),entry,ready:false,expires:Date.now()+30000,finish:outcome=>{
        if(this.voiceDecision!==gate)return
        this.voiceDecision=null
        clearTimeout(timer)
        if(gate.ready)send(this.worker,'gate off')
        if(this.notice==='未匹配口令，请重说')this.notice=''
        if(outcome)entry.answered=true
        if(!res.destroyed&&!res.writableEnded)answer(200,outcome?{ticket:x.ticket,outcome,at:Date.now()}:{})
        resolve()
        this.draw(true)
      }}
      const timer=setTimeout(()=>gate.finish(),30000)
      this.voiceDecision=gate
      res.once('close',()=>gate.finish())
      this.draw(true)
    })
  }
  decideBySpeech(key,tag){
    const gate=this.voiceDecision
    if(!gate||!gate.ready||gate.tag!==tag||this.muted||this.standby||!this.capturing||
       Date.now()>=gate.expires||this.approvals.size!==1||
       this.approvals.values().next().value!==gate.entry)return
    if(key==='拒绝')gate.finish('rejected')
    else if(gate.entry.ticket){
      if(key==='允许控制'||(key==='允许'&&this.opts.sessionPhrase==='short'))gate.finish('allowed-session')
      else this.notice='未匹配口令，请重说'
    }else if(key==='允许')gate.finish('allowed-once')
  }
  approvalEvent({type,data}){
    if(type==='approval/asked'){
      this.approvals.set(data.id,{tool:caption(data.toolName,30),reason:caption(data.reason,100),
        name:data.toolName,callId:data.callId??null})
    }else if(type==='approval/decided'){
      if(this.approvals.get(data.id)?.answered){
        this.notice=data.outcome==='allowed-once'?'已允许一次':data.outcome==='rejected'?'已拒绝':'审批已结束'
      }
      this.approvals.delete(data.id)
    }else if(type==='turn/end'||type==='turn/start'){
      this.approvals.clear()
    }else return false
    this.genericApproval=false
    this.voiceDecision?.finish()
    this.approvalRevision++
    return true
  }
  restoreApprovals(snapshot){
    // Opening during an existing request must not replay any old chat text.
    for(const r of snapshot.records??[])if(r.type==='event')this.approvalEvent(r.event)
    if(typeof this.api.state==='function')void this.checkPending()
  }
  async checkPending(){
    const revision=this.approvalRevision
    try{
      const current=await this.api.state({sessionId:this.id},this.signal)
      if(this.signal.aborted||revision!==this.approvalRevision)return
      // A short history page may omit the original request. A cold session
      // may also have an unpaired audit entry from a previous process.
      this.genericApproval=current.pendingInput?.includes('approval')===true
      if(!this.genericApproval && current.running===false){this.approvals.clear();this.voiceDecision?.finish()}
      this.draw(true)
    }catch{/* Live approval events remain authoritative if this optional read fails. */}
  }
  packet(p){
    if(this.signal.aborted)return
    if(p.type==='projection'){
      for(const c of p.changes)if(c.key==='contextPressure'){this.pressure(c.val);this.draw()}
      return
    }
    if(p.type==='assistant-stream'){
      const f=p.frame
      if(f.type==='start'){
        this.attempt=f.attemptId
        this.stream=''
      }else if(f.type==='chunk'&&f.attemptId===this.attempt){
        const c=f.chunk
        if(c?.type==='text-delta'&&typeof c.text==='string'){
          this.stream=(this.stream+c.text).slice(-700)
          this.reply=tidy(this.stream)
          this.draw()
        }
      }else if(f.type==='end'){
        if(f.outcome?.kind==='abandoned' && this.attempt===f.attemptId)this.reply=''
        this.attempt=null
      }
      return
    }
    if(p.type!=='event')return
    const {type,data}=p.event
    if(this.approvalEvent(p.event)&&type.startsWith('approval/')){
      this.draw(true)
      return
    }
    if(type==='turn/start'){
      this.busy=true
      this.waiting=false
      if(this.interrupted && this.sending)void this.cancel()
      else this.interrupted=false
      this.notice=''
      this.reply=''
    }else if(type==='assistant/message'){
      const blocks=data.message?.content
      if(!Array.isArray(blocks))return
      const text=tidy(blocks.filter(b=>b.type==='text').map(b=>b.text).join(' '))
      if(text)this.reply=text
    }else if(type==='turn/end'){
      this.waiting=false
      this.busy=false
      this.notice=''
      if(this.interrupted){this.notice='已停止';this.interrupted=false}
      if(data?.reason?.kind==='error'){
        this.reply='本轮处理失败，请查看 DSH。'
      }else if(data?.reason?.kind && data.reason.kind!=='completed'){
        this.notice='本轮已中断'
        this.reply='本轮已中断。'
      }else if(!this.reply)this.reply='本轮已结束。'
    }else if(type==='tool/call'){
      this.notice='操作中 · 监听中'
    }else if(type==='tool/result'){
      this.notice=''
    }else if(type==='session/error'){
      this.reply='任务出现错误，请查看 DSH。'
    }else return
    this.draw()
  }
  maybeListen(){
    if(this.signal.aborted||!this.loaded||!this.windowReady||this.capturing)return
    if(this.muted){clearTimeout(this.timeout);return}
    this.stage='打开麦克风'
    send(this.hud,'listen')
  }
  resetAudio(){
    this.voiceDecision?.finish()
    this.epoch++
    this.voiceState=''
    this.standby=false
    send(this.worker,'reset '+this.epoch)
  }
  mute(){
    if(this.signal.aborted||this.muted)return
    this.muted=true
    this.capturing=false
    this.resetAudio()
    send(this.hud,'mute')
    this.draw(true)
  }
  resume(){
    if(!this.muted || this.signal.aborted)return
    this.muted=false
    this.stage='打开麦克风'
    send(this.hud,'unmute')
    this.maybeListen()
    this.draw(true)
  }
  nativeLine(line){
    if(this.signal.aborted)return
    if(line.startsWith('shown ')){
      const gate=this.voiceDecision
      if(gate&&!gate.ready&&line==='shown '+gate.tag){
        gate.ready=send(this.worker,'gate '+gate.tag)
      }
      return
    }
    if(line.startsWith('#')){
      if(this.capturing&&!this.muted){
        if(this.worker.stdin.writableLength>100000 || !send(this.worker,line))
          this.close('语音处理跟不上录音，已停止。')
      }
      return
    }
    switch(line){
      case 'ready':this.windowReady=true;this.maybeListen();break
      case 'listening':
        if(this.muted){send(this.hud,'mute');return}
        this.capturing=true
        clearTimeout(this.timeout)
        this.notice=''
        this.draw(true)
        break
      case 'muted':
        if(this.loaded&&this.windowReady)clearTimeout(this.timeout)
        if(!this.muted){
          this.muted=true;this.capturing=false;this.resetAudio();this.draw(true)
        }
        break
      case 'resume':this.resume();break
      case 'emergency':this.stop(true);break
      case 'close':this.close();break
      case 'hotkey-error':this.close('Ctrl+Alt+F8 或 F9 被占用，请关闭冲突程序再试。');break
      case 'mic-error':this.close('录音失败，请检查 Windows 默认麦克风和权限。');break
    }
  }
  recognized(x){
    if(this.signal.aborted)return
    if(x.error){this.close(String(x.error));return}
    if(x.event==='ready'){this.loaded=true;this.maybeListen();return}
    if(!this.capturing||this.muted||x.epoch!==this.epoch)return
    if(x.event==='speech')this.voiceState='正在收音'
    if(x.event==='decode')this.voiceState='正在识别'
    if(x.event==='result'){
      this.voiceState=''
      const text=tidy(x.text)
      const key=command(text)
      if(!key)return this.draw()
      if(key==='允许'||key==='拒绝'||key==='允许控制'){
        if(/^(允许|拒绝|允许控制)[。！？.!?，,]*$/u.test(text))this.decideBySpeech(key,x.approvalTag)
        return this.draw()
      }
      if(['退出语音模式','关闭语音模式','停止监听','关闭监听'].includes(key))return this.close()
      if(['紧急停止','全部停止'].includes(key))return this.stop(true)
      if(['停止操作','停止任务','取消任务','停止执行'].includes(key))return this.stop(false)
      if(['暂停监听','暂停聆听','暂停收听'].includes(key)){
        this.resetAudio()
        this.standby=true
        this.reply='仅本地识别口令。说“继续监听”恢复发送。'
        return this.draw(true)
      }
      if(['继续监听','恢复监听','继续聆听'].includes(key)){
        this.standby=false;this.notice='';this.reply='已恢复自动发送。'
        return this.draw(true)
      }
      if(this.standby)return
      // Never forward a misheard decision or a late approval-window result as a new task.
      if(this.voiceDecision||x.approvalTag){
        if(this.voiceDecision)this.notice='未匹配口令，请重说'
        return this.draw()
      }
      void this.submit(text)
    }
    this.draw()
  }
  async submit(text){
    const active=this.busy||this.waiting
    this.question=text
    if(!active)this.reply=''
    this.notice=active?'正在补充指令':''
    this.waiting=true
    this.sending=(this.sending||0)+1
    this.draw(true)
    try{
      const req={sessionId:this.id,requestId:randomUUID(),mode:active?'steer':'queue',
        content:[{type:'text',text}],clientTimeZone:Intl.DateTimeFormat().resolvedOptions().timeZone}
      const result=await this.api.prompt(req,this.signal)
      if(!result?.accepted)throw Error('not accepted')
      if(active&&this.notice==='正在补充指令'){this.notice='已提交补充指令';this.draw()}
      if(this.interrupted)this.cancel()
    }catch{
      this.waiting=false
      this.reply='发送失败，未重试。请在 DSH 中检查会话。'
      this.draw()
    }finally{
      this.sending--
    }
  }
  cancel(){
    try {return Promise.resolve(this.api.cancel({sessionId:this.id})).catch(()=>false)}
    catch{return Promise.resolve(false)}
  }
  stop(exit){
    const inStandby=this.standby
    this.interrupted=true
    this.resetAudio()
    this.standby=inStandby
    this.notice='正在停止'
    this.draw(true)
    this.cancel().then(ok=>{
      if(!ok){this.reply='请在 DSH 中确认任务已停止。';this.notice='停止未确认'}
      else if(!this.busy){this.notice='';this.reply='已请求停止任务。';if(!this.sending)this.interrupted=false}
      this.draw()
    })
    if(exit)this.close()
  }
  close(error=''){
    if(this.signal.aborted)return
    this.abort.abort()
    this.voiceDecision?.finish()
    clearInterval(this.pulse)
    clearTimeout(this.timeout)
    clearTimeout(this.paint)
    retire(this.hud,true)
    retire(this.worker,false)
    this.closed(error)
  }
}

export function apply(ctx) {
  let session=null, error='',disposed=false
  const api=ctx.sessionController
  const status=()=>session?{on:true,id:session.id,muted:session.muted,state:session.state,capturing:session.capturing,standby:session.standby,voiceApproval:!!session.opts.voiceApproval}:{on:false,error}
  async function handler(req,res,peer) {
    function answer(code,data){
      res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'})
      res.end(JSON.stringify(data))
    }
    if(disposed||!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)||
      peer?.principal?.kind!=='owner'||req.headers['x-skyvoice']!=='1'||req.headers.origin&&req.headers.origin!=='dsh-app://app'){
      return answer(403,{error:'仅允许本机 DSH 桌面端操作。'})
    }
    if(req.method==='GET')return answer(200,status())
    if(req.method!=='POST'||req.headers['content-type']!=='application/json')return answer(405,{})
    try{
      let body=''
      for await(const part of req){body+=part;if(body.length>1024)return answer(413,{})}
      const x=JSON.parse(body)
      if(x.action==='start'){
        if(session)return answer(409,{error:'已有语音会话，请先关闭。'})
        if(!/^session-[a-zA-Z0-9-]{10,80}$/.test(x.id))return answer(400,{error:'请先打开已有会话。'})
        error=''
        const opts={seconds:[5,8,15].includes(x.seconds)?x.seconds:8,left:x.left===true,
          voiceApproval:x.voiceApproval===true,
          sessionPhrase:['full','short'].includes(x.sessionPhrase)?x.sessionPhrase:'manual',
          opacity:[72,88,96].includes(x.opacity)?x.opacity:88,
          silence:[0.6,0.8,1.2,1.6].includes(x.silence)?x.silence:0.8}
        const instance=new VoiceSession(api,x.id,opts,message=>{
          if(session===instance){session=null;error=message}
        })
        session=instance
        const timeout=setTimeout(()=>instance.close('无法连接到该会话。'),12000)
        try{await instance.open()}catch{instance.close('会话连接失败，请选择一个已建立的主会话。')}
        finally{clearTimeout(timeout)}
      }else if(session && x.id===session.id){
        if(x.action==='mirrorQuestion')return answer(200,{mirrored:await session.mirrorQuestion(x)})
        if(x.action==='removeQuestion'){session.removeQuestion(x.ticket);return answer(200,{})}
        if(x.action==='waitSpeech')return await session.waitForSpeech(x,res,answer)
        if(x.action==='close')session.close()
        else if(x.action==='mute')session.mute()
        else if(x.action==='resume')session.resume()
        else if(x.action==='emergency')session.stop(true)
        else return answer(400,{})
      }else return answer(409,{error:'语音会话已发生变化，请刷新。'})
      answer(200,status())
    }catch{answer(400,{error:'语音请求失败，请检查 DSH 会话。'})}
  }
  ctx.effect(()=>{
    const off=ctx.webServer.register({kind:'exact',path:endpoint,auth:'required',handler})
    return ()=>{disposed=true;session?.close();off()}
  },'SkyVoice controls')
}
