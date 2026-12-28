// Isolate the native ONNX runtime from DSH. All audio stays in memory.
const path = require('node:path')
const fs = require('node:fs')
const readline = require('node:readline')
const emit = (v) => process.stdout.write(JSON.stringify(v) + '\n')
function fail(message) {
  emit({ error: message })
  process.exitCode = 1
  process.stdin.destroy()
}

function start() {
  const runtime = path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'node_modules')
  const sdk = require(path.join(runtime, 'sherpa-onnx-node'))
  const directory = path.resolve(process.argv[2])
  const silence = Number(process.argv[3])
  if (!(silence >= 0.45 && silence <= 2)) throw Error('silence')
  const model = path.join(directory, 'sensevoice-onnx', 'model.int8.onnx')
  const tokens = path.join(directory, 'sensevoice-onnx', 'tokens.txt')
  const vad = path.join(directory, 'silero', 'silero_vad.onnx')
  if (![model, tokens, vad].every(f => fs.existsSync(f))) {
    return fail('请先在 DSH 语音输入设置中准备本地 SenseVoice 模型。')
  }
  const decoder = new sdk.OfflineRecognizer({
    featConfig: {sampleRate:16000, featureDim:80},
    modelConfig: {
      senseVoice: {model, language:'auto', useInverseTextNormalization:1},
      tokens, numThreads:2, provider:'cpu', debug:0
    }
  })
  const detector = new sdk.Vad({
    sileroVad:{model:vad, threshold:0.52, minSilenceDuration:silence,
      minSpeechDuration:0.22, maxSpeechDuration:25, windowSize:512},
    sampleRate:16000, numThreads:1, provider:'cpu', debug:0
  }, 32)
  let epoch = 0, talking = false, pending = Promise.resolve(), queued = 0
  const history = new Float32Array(16000*32)
  let offset = 0
  let frames=0, gate='', gateStart=Infinity
  function submit(segment) {
    if (segment.samples.length < 3200) return
    if (queued >= 4) return fail('识别积压，已停止监听。请降低系统负载再试。')
    const id = epoch
    // Bind to the start of speech, never to the time asynchronous recognition finishes.
    const approvalTag = segment.start >= gateStart ? gate : ''
    const pad = Math.max(0, Math.min(3200,segment.start))
    const samples = new Float32Array(segment.samples.length+pad)
    for (let j=0;j<pad;j++) samples[j] = history[(segment.start-pad+j)%history.length]
    samples.set(segment.samples,pad)
    queued++
    emit({epoch:id, event:'decode'})
    pending = pending.then(async () => {
      if (id !== epoch) return
      const stream = decoder.createStream()
      stream.acceptWaveform({sampleRate:16000, samples})
      const result = await decoder.decodeAsync(stream)
      if (id === epoch) emit({epoch:id, event:'result', approvalTag, text:result.text.trim()})
    }).catch(()=>fail('本地语音识别失败，请重新开启。')).finally(()=>{queued--})
  }
  const input = readline.createInterface({input:process.stdin, crlfDelay:Infinity})
  input.on('line', line => {
    if(line==='gate off'){
      gate=''
      gateStart=Infinity
      return
    }
    if(line.startsWith('gate ')){
      gate=line.slice(5)
      gateStart=frames+3200
      return
    }
    if (line.startsWith('reset ')) {
      epoch = Number(line.slice(6))
      detector.reset()
      history.fill(0)
      offset = 0
      frames=0
      gate=''; gateStart=Infinity
      talking = false
      return
    }
    if (!line.startsWith('#') || line.length > 1500) return
    const b = Buffer.from(line.slice(1),'base64')
    if (b.length !== 1024) return
    const frame = new Float32Array(512)
    for (let i=0;i<512;i++) frame[i]=b.readInt16LE(i*2)/32768
    history.set(frame, offset)
    offset=(offset+512)%history.length
    detector.acceptWaveform(frame)
    frames+=frame.length
    if (talking !== detector.isDetected()) {
      talking = detector.isDetected()
      if (talking) emit({epoch,event:'speech'})
    }
    while (!detector.isEmpty()) {
      submit(detector.front(false))
      detector.pop()
    }
  })
  input.on('close',()=>pending.finally(()=>process.exit(process.exitCode || 0)))
  emit({event:'ready'})
}
try { start() } catch { fail('无法加载 DSH 本地语音运行库或模型。') }
