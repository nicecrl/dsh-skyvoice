using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace SkyVoice {
    // Use window messages so that buffer recycling and device shutdown never race.
    sealed class Recorder : IDisposable {
        [StructLayout(LayoutKind.Sequential, Pack=2)]
        struct Format {
            public ushort tag, channels;
            public uint rate, bytesPerSec;
            public ushort align, bits, extra;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct Header {
            public IntPtr data;
            public uint capacity, recorded;
            public IntPtr user;
            public uint flags, loops;
            public IntPtr next, reserved;
        }
        [DllImport("winmm.dll")] static extern uint waveInOpen(out IntPtr h, uint id, ref Format fmt, IntPtr window, IntPtr user, uint flags);
        [DllImport("winmm.dll")] static extern uint waveInPrepareHeader(IntPtr h, IntPtr buf, uint size);
        [DllImport("winmm.dll")] static extern uint waveInAddBuffer(IntPtr h, IntPtr buf, uint size);
        [DllImport("winmm.dll")] static extern uint waveInStart(IntPtr h);
        [DllImport("winmm.dll")] static extern uint waveInReset(IntPtr h);
        [DllImport("winmm.dll")] static extern uint waveInUnprepareHeader(IntPtr h, IntPtr buf, uint size);
        [DllImport("winmm.dll")] static extern uint waveInClose(IntPtr h);
        readonly Dictionary<IntPtr,IntPtr> buffers = new Dictionary<IntPtr,IntPtr>();
        readonly uint size = (uint)Marshal.SizeOf(typeof(Header));
        readonly byte[] audio = new byte[1024];
        IntPtr device;
        public bool Active { get { return device!=IntPtr.Zero; } }
        static void Check(uint err) { if(err!=0) throw new InvalidOperationException("waveIn "+err); }
        public void Start(IntPtr window) {
            if(Active) return;
            var format=new Format { tag=1, channels=1, rate=16000, bytesPerSec=32000, align=2, bits=16 };
            try {
                Check(waveInOpen(out device, 0xffffffff, ref format, window, IntPtr.Zero, 0x10000));
                for(int i=0;i<10;i++){
                    IntPtr header=Marshal.AllocHGlobal((int)size), data=Marshal.AllocHGlobal(audio.Length);
                    buffers.Add(header,data);
                    Marshal.StructureToPtr(new Header { data=data, capacity=(uint)audio.Length },header,false);
                    Check(waveInPrepareHeader(device,header,size));
                    Check(waveInAddBuffer(device,header,size));
                }
                Check(waveInStart(device));
            } catch { Dispose(); throw; }
        }
        public void Receive(IntPtr source, IntPtr ptr) {
            if(!Active || source!=device || !buffers.ContainsKey(ptr))return;
            var header=(Header)Marshal.PtrToStructure(ptr,typeof(Header));
            if ((header.flags & 1)==0) return;
            if(header.recorded==audio.Length){
                Marshal.Copy(header.data,audio,0,audio.Length);
                Console.WriteLine("#"+Convert.ToBase64String(audio));
            }
            Check(waveInAddBuffer(device,ptr,size));
        }
        public void Dispose(){
            if(!Active) return;
            IntPtr old=device;
            device=IntPtr.Zero;
            waveInReset(old);
            foreach(var pair in buffers){
                waveInUnprepareHeader(old,pair.Key,size);
                Marshal.FreeHGlobal(pair.Value);
                Marshal.FreeHGlobal(pair.Key);
            }
            buffers.Clear();
            waveInClose(old);
            Array.Clear(audio,0,audio.Length);
        }
    }

    sealed class Hud : Form {
        [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr hwnd,int id,uint mods,uint key);
        [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr hwnd,int id);
        [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h,IntPtr after,int x,int y,int w,int height,uint flags);
        [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
        [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h,int n);
        [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr h,int n,int value);
        bool movable, dragging, moved;
        Point grab, location;
        string context="上下文 —";
        void DragMode(){
            bool enabled=dragging || ((GetAsyncKeyState(17)&0x8000)!=0 && (GetAsyncKeyState(18)&0x8000)!=0);
            if(enabled==movable)return;
            movable=enabled;
            int style=GetWindowLong(Handle,-20);
            SetWindowLong(Handle,-20,enabled?style&~32:style|32);
            Cursor=enabled?Cursors.SizeAll:Cursors.Default;
            Invalidate();
        }
        protected override void OnMouseDown(MouseEventArgs e){
            if(!movable)return;
            if(e.Button==MouseButtons.Right){moved=false;PositionHud();return;}
            if(e.Button!=MouseButtons.Left)return;
            grab=e.Location; location=Location;dragging=true;Capture=true;
        }
        protected override void OnMouseMove(MouseEventArgs e){
            if(!dragging)return;
            Point pt=Control.MousePosition;
            moved=true;location=new Point(pt.X-grab.X,pt.Y-grab.Y);PositionHud();
        }
        protected override void OnMouseUp(MouseEventArgs e){dragging=false;Capture=false;DragMode();}
        protected override void OnMouseCaptureChanged(EventArgs e){if(!Capture)dragging=false;base.OnMouseCaptureChanged(e);}
        readonly Recorder recorder=new Recorder();
        readonly JavaScriptSerializer json=new JavaScriptSerializer();
        readonly System.Windows.Forms.Timer timer=new System.Windows.Forms.Timer();
        readonly NotifyIcon tray=new NotifyIcon();
        readonly Font label,body,meta;
        readonly float scale;
        readonly bool preview;
        string status="正在准备", question="", reply="", code="";
        string permissionTool="", permissionReason="", gate="", shownGate="";
        int permissionCount, bannerHeight;
        bool standby, muted, sessionScope, fullPhrase;
        readonly string[] phrases={"暂停监听","继续监听","停止操作","关闭语音模式","紧急停止"};
        DateTime activity=DateTime.UtcNow, heartbeat=DateTime.UtcNow, lastTop=DateTime.MinValue;
        bool expanded=false, busy, shuttingDown, pinnedLeft, micBlocked;
        int hideSeconds=8, yText, answerHeight;
        int U(float x){return (int)Math.Round(scale*x);}
        protected override bool ShowWithoutActivation { get {return true;} }
        protected override CreateParams CreateParams {
            get {var cp=base.CreateParams;cp.ExStyle |= 0x08000000 | 0x80 | 0x20 | 0x80000;return cp;}
        }
        public Hud(bool sample) {
            preview=sample;
            using(var g=Graphics.FromHwnd(IntPtr.Zero)){scale=Math.Max(1f,g.DpiX/96f);}
            label=new Font("Microsoft YaHei UI",U(13),FontStyle.Bold,GraphicsUnit.Pixel);
            body=new Font("Microsoft YaHei UI",U(15),FontStyle.Regular,GraphicsUnit.Pixel);
            meta=new Font("Microsoft YaHei UI",U(12),FontStyle.Regular,GraphicsUnit.Pixel);
            Text="SkyVoice · DSH";
            FormBorderStyle=FormBorderStyle.None; StartPosition=FormStartPosition.Manual;
            ShowInTaskbar=false; TopMost=true; Opacity=0.88; DoubleBuffered=true;
            BackColor=Color.FromArgb(18,25,38);
            AutoScaleMode=AutoScaleMode.None;
            PositionHud();
            timer.Interval=90;
            timer.Tick+=(sender,args)=>{
                if((DateTime.UtcNow-heartbeat).TotalSeconds>18) { Close();return; }
                DragMode();PositionHud();
            };
        }
        static string Tail(string s,int limit) {
            if(s.Length<=limit)return s;
            int n=s.Length-limit;
            if(Char.IsLowSurrogate(s[n]))n++;
            return "…"+s.Substring(n);
        }
        const TextFormatFlags Multi=TextFormatFlags.WordBreak|TextFormatFlags.NoPrefix|TextFormatFlags.NoPadding|TextFormatFlags.TextBoxControl;
        const TextFormatFlags Single=TextFormatFlags.NoPrefix|TextFormatFlags.NoPadding|TextFormatFlags.SingleLine|TextFormatFlags.VerticalCenter|TextFormatFlags.EndEllipsis;
        string shown="";
        void PositionHud(){
            expanded=permissionCount>0 || ((reply.Length+question.Length>0)&&(busy || (DateTime.UtcNow-activity).TotalSeconds<hideSeconds));
            int w=U(expanded?416:388), h=U(74);
            bannerHeight=permissionCount==0?0:U((permissionReason.Length>0?60:36)+(gate.Length>0?29:0));
            if(expanded){
                int available=w-U(36);
                shown=Tail(reply,230);
                yText=bannerHeight+U(question.Length>0?77:49);
                for(;;){
                    answerHeight=shown.Length==0?0:TextRenderer.MeasureText(shown,body,new Size(available,10000),Multi).Height;
                    if(answerHeight<=U(138) || shown.Length<6)break;
                    shown=Tail(shown,shown.Length-5);
                }
                h=yText+answerHeight+U(66);
            }
            Rectangle area=Screen.FromHandle(GetForegroundWindow()).WorkingArea;
            int x=pinnedLeft?area.Left+U(18):area.Right-w-U(18);
            int y=area.Top+U(52);
            if(moved){
                area=Screen.FromPoint(location).WorkingArea;
                x=Math.Max(area.Left,Math.Min(location.X,area.Right-w));
                y=Math.Max(area.Top,Math.Min(location.Y,area.Bottom-h));
            }
            if(Width!=w || Height!=h || Left!=x || Top!=y){
                SetBounds(x,y,w,h);
                int d=U(26);
                using(var path=new GraphicsPath()){
                    path.AddArc(0,0,d,d,180,90); path.AddArc(w-d,0,d,d,270,90);
                    path.AddArc(w-d,h-d,d,d,0,90);path.AddArc(0,h-d,d,d,90,90);path.CloseFigure();
                    var previous=Region; Region=new Region(path); if(previous!=null)previous.Dispose();
                }
                Invalidate();
            }
            if(IsHandleCreated && !preview && (DateTime.UtcNow-lastTop).TotalMilliseconds>=1400){
                SetWindowPos(Handle,new IntPtr(-1),0,0,0,0,0x13);
                lastTop=DateTime.UtcNow;
            }
        }
        void DrawApproval(Graphics g){
            if(permissionCount==0)return;
            Color amber=Color.FromArgb(255,204,116);
            int top=U(40), left=U(18), right=Width-U(18);
            using(var bg=new SolidBrush(Color.FromArgb(58,43,27)))g.FillRectangle(bg,0,top,Width,bannerHeight);
            using(var stripe=new SolidBrush(amber))g.FillRectangle(stripe,0,top,U(3),bannerHeight);
            string title=permissionCount>1?"待审批 "+permissionCount+" 项":sessionScope?"会话授权":"等待权限确认";
            if(permissionTool.Length>0)title+="  ·  "+permissionTool;
            TextRenderer.DrawText(g,title,label,new Rectangle(left,top,right-left-U(112),U(36)),amber,Single);
            TextRenderer.DrawText(g,gate.Length>0?(sessionScope?"整个会话有效":"仅限本次"):"请回 DSH 处理",meta,new Rectangle(right-U(111),top,U(111),U(36)),amber,Single|TextFormatFlags.Right);
            if(permissionReason.Length>0)
                TextRenderer.DrawText(g,permissionReason,meta,new Rectangle(left,top+U(30),right-left,U(23)),Color.FromArgb(253,231,195),Single);
            if(gate.Length>0){
                string phrase=sessionScope&&fullPhrase?"允许控制":"允许";
                TextRenderer.DrawText(g,"请单独说「"+phrase+"」或「拒绝」",label,new Rectangle(left,top+bannerHeight-U(32),right-left,U(26)),amber,Single);
                if(!preview && gate!=shownGate){shownGate=gate;Console.WriteLine("shown "+gate);}
            }
        }
        void DrawCommands(Graphics g){
            int y=Height-U(34);
            using(var pen=new Pen(Color.FromArgb(52,67,88)))g.DrawLine(pen,U(16),y,Width-U(16),y);
            Color dim=Color.FromArgb(149,166,192), mint=Color.FromArgb(87,228,191);
            TextRenderer.DrawText(g,"口令",meta,new Rectangle(U(16),y,U(32),U(32)),muted?dim:mint,Single);
            int left=U(48), space=Width-left-U(12);
            int[] units={5,5,5,7,5};
            int pos=0;
            for(int i=0;i<phrases.Length;i++){
                int x=left+space*pos/27;
                pos+=units[i];
                int w=left+space*pos/27-x;
                Color color=muted?dim:(standby&&i==1?mint:(i==4?Color.FromArgb(255,175,152):Color.FromArgb(209,222,240)));
                TextRenderer.DrawText(g,phrases[i],meta,new Rectangle(x,y,w,U(32)),color,Single|TextFormatFlags.HorizontalCenter);
            }
        }
        protected override void OnPaint(PaintEventArgs ev){
            Graphics g=ev.Graphics;g.SmoothingMode=SmoothingMode.AntiAlias;
            Color accent=status.Contains("待机")||status.Contains("确认")?Color.FromArgb(255,201,120):
                (recorder.Active||preview?Color.FromArgb(87,228,191):Color.FromArgb(162,178,198));
            using(var p=new Pen(accent,U(2))){
                p.StartCap=p.EndCap=LineCap.Round;
                int[] heights={3,8,5,10,3};
                for(int i=0;i<5;i++)g.DrawLine(p,U(16+4*i),U(20-heights[i]),U(16+4*i),U(20+heights[i]));
            }
            TextRenderer.DrawText(g,"SkyVoice",label,new Rectangle(U(42),0,U(70),U(40)),Color.White,Single);
            TextRenderer.DrawText(g,context,meta,new Rectangle(U(112),0,U(99),U(40)),Color.FromArgb(174,205,239),Single);
            TextRenderer.DrawText(g,movable?"拖动 · 右键复位":status,label,new Rectangle(U(211),0,Width-U(225),U(40)),accent,Single|TextFormatFlags.Right);
            DrawCommands(g);
            if(!expanded)return;
            if(permissionCount>0)DrawApproval(g);
            else using(var p=new Pen(Color.FromArgb(49,61,78)))g.DrawLine(p,U(16),U(40),Width-U(16),U(40));
            if(question.Length>0)TextRenderer.DrawText(g,"我  ·  "+question,meta,new Rectangle(U(18),bannerHeight+U(44),Width-U(36),U(28)),Color.FromArgb(159,186,219),Single);
            if(shown.Length>0)TextRenderer.DrawText(g,shown,body,new Rectangle(U(18),yText,Width-U(36),answerHeight+U(3)),Color.FromArgb(241,246,253),Multi);
            TextRenderer.DrawText(g,"Ctrl+Alt+F8  "+(muted?"恢复":"静音")+"    Ctrl+Alt+F9  紧急停止   ·   "+code,meta,new Rectangle(U(18),Height-U(61),Width-U(36),U(23)),Color.FromArgb(149,166,192),Single);
        }
        void ShowState(Dictionary<string,object> d){
            context=(string)d["context"];status=(string)d["state"]; question=(string)d["question"];reply=(string)d["reply"];
            object value;
            muted=d.TryGetValue("muted",out value) && (bool)value;
            standby=d.TryGetValue("standby",out value) && (bool)value;
            var request=d.TryGetValue("approval",out value)?value as Dictionary<string,object>:null;
            permissionCount=request==null?0:(int)request["count"];
            permissionTool=request==null?"":(string)request["tool"];
            permissionReason=request==null?"":(string)request["reason"];
            sessionScope=request!=null && request.TryGetValue("sessionScope",out value) && (bool)value;
            fullPhrase=request!=null && request.TryGetValue("fullPhrase",out value) && (bool)value;
            gate=request!=null && request.TryGetValue("gate",out value)?(string)value:"";
            code=(string)d["code"];busy=(bool)d["busy"];
            pinnedLeft=(bool)d["left"];hideSeconds=(int)d["seconds"];
            double alpha=(int)d["opacity"]/100.0;
            if(Opacity!=alpha)Opacity=alpha;
            activity=DateTime.UtcNow;PositionHud();Invalidate();
        }
        protected override void OnShown(EventArgs e){
            base.OnShown(e);
            if(preview)return;
            if(!RegisterHotKey(Handle,8,0x4003,0x77)||!RegisterHotKey(Handle,9,0x4003,0x78)){
                Console.WriteLine("hotkey-error");Close();return;
            }
            var menu=new ContextMenuStrip();
            menu.Items.Add("静音 / 恢复    Ctrl+Alt+F8",null,(s,a)=>Toggle());
            menu.Items.Add("停止任务并关闭    Ctrl+Alt+F9",null,(s,a)=>Emergency());
            menu.Items.Add("关闭语音模式",null,(s,a)=>{Console.WriteLine("close");Close();});
            tray.ContextMenuStrip=menu;tray.Icon=SystemIcons.Application;tray.Text="DSH SkyVoice · 右键控制";tray.Visible=true;
            timer.Start();
            var thread=new Thread(new ThreadStart(ReadCommands)); thread.IsBackground=true;thread.Start();
            Console.WriteLine("ready");
        }
        void Toggle(){
            if(!micBlocked){micBlocked=true;recorder.Dispose();Console.WriteLine("muted");}
            else Console.WriteLine("resume");
        }
        void Emergency(){
            recorder.Dispose();Console.WriteLine("emergency");Close();
        }
        protected override void WndProc(ref Message message){
            if(message.Msg==0x312){
                if(message.WParam.ToInt32()==9)Emergency();else Toggle();return;
            }
            if(message.Msg==0x3c0){
                try{recorder.Receive(message.WParam,message.LParam);}
                catch{Console.WriteLine("mic-error");Close();}
                return;
            }
            base.WndProc(ref message);
        }
        void ReadCommands(){
            try{
                string line;
                while((line=Console.ReadLine())!=null){
                    string value=line;
                    BeginInvoke((Action)(()=>Receive(value)));
                }
            }catch{}
            try{ BeginInvoke((Action)Close); }catch{}
        }
        void Receive(string line){
            if(shuttingDown)return;
            heartbeat=DateTime.UtcNow;
            try{
                if(line=="pulse")return;
                if(line=="quit"){Close();return;}
                if(line=="listen"){
                    if(!micBlocked){recorder.Start(Handle);Console.WriteLine("listening");}
                    return;
                }
                if(line=="mute"){micBlocked=true;recorder.Dispose();return;}
                if(line=="unmute"){micBlocked=false;return;}
                ShowState(json.Deserialize<Dictionary<string,object>>(line));
            }catch{Console.WriteLine("mic-error");Close();}
        }
        protected override void OnFormClosing(FormClosingEventArgs e){
            shuttingDown=true;timer.Stop();recorder.Dispose();
            if(!preview){ UnregisterHotKey(Handle,8); UnregisterHotKey(Handle,9); }
            tray.Visible=false;tray.Dispose();base.OnFormClosing(e);
        }
        [STAThread] static void Main(string[] args) {
            SetProcessDPIAware();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            bool preview=(args.Length==2 || args.Length==3) && args[0]=="--preview";
            if(!preview && (args.Length!=1 || args[0]!="--pipe" || !Console.IsInputRedirected || !Console.IsOutputRedirected))return;
            if(!preview){
                Console.SetIn(new StreamReader(Console.OpenStandardInput(),new UTF8Encoding(false)));
                Console.SetOut(new StreamWriter(Console.OpenStandardOutput(),new UTF8Encoding(false)){AutoFlush=true});
            }
            using(var hud=new Hud(preview)){
                if(preview){
                    string mode=args.Length==3?args[2]:"reply";
                    bool idle=mode=="idle", cua=mode=="cua", ask=mode=="approval"||cua;
                    hud.Receive(hud.json.Serialize(new {
                        state=idle?"正在聆听":"处理中 · 监听中",context="上下文 68%",code="DEMO",
                        question=idle?"":"请检查示例项目的构建状态。",
                        reply=idle?"":ask?"正在等待你的确认。":"构建完成，所有测试均已通过。",
                        approval=ask?new {count=1,sessionScope=cua,fullPhrase=cua,tool=cua?"键盘和鼠标":"执行命令",
                            reason=cua?"允许智能体直接控制键盘和鼠标？操作可能被打断。":"需要读取项目配置。",gate="preview"}:null,
                        busy=!idle,seconds=8,left=false,opacity=88,muted=false,standby=false
                    }));
                    using(var image=new Bitmap(hud.Width,hud.Height)){hud.DrawToBitmap(image,hud.ClientRectangle);image.Save(args[1],System.Drawing.Imaging.ImageFormat.Png);}
                    return;
                }
                Application.Run(hud);
            }
        }
    }
}
