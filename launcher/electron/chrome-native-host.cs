using System;
using System.IO;
using System.Net;
using System.Text;
using System.Collections.Generic;
using System.Collections.Concurrent;
using System.Threading;
using System.Web.Script.Serialization;

internal static class ChromeNativeHost {
    internal const string Origin = "chrome-extension://mcimkhafgpcecjdjjiljhljdkaggapfa/";
    internal const string HostName = "com.feno.bridge.pc2";
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024 };
    static readonly Stream Input = Console.OpenStandardInput(), Output = Console.OpenStandardOutput();
    static readonly BlockingCollection<string> Inbox = new BlockingCollection<string>(8);
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    const int MaxInput = 32 * 1024 * 1024;
    const int MaxInFlight = 2;
    static volatile bool Closed;
    sealed class PendingCommand {
        internal string Lane;
        internal DateTime Deadline;
        internal DateTime HeartbeatAt;
    }
    static byte[] ReadExact(int length) {
        byte[] buffer = new byte[length]; int at=0;
        while(at<length) { int n=Input.Read(buffer,at,length-at); if(n==0) throw new EndOfStreamException(); at+=n; }
        return buffer;
    }
    static void ReadLoop() {
        try {
            while(!Closed) {
                int length=BitConverter.ToInt32(ReadExact(4),0);
                if(length<1||length>MaxInput)throw new InvalidDataException();
                if(!Inbox.TryAdd(Utf8.GetString(ReadExact(length)),1000))break;
            }
        }catch{} finally {Closed=true;Inbox.CompleteAdding();}
    }
    static void Send(object message) {
        byte[] data=Utf8.GetBytes(Json.Serialize(message));
        if(data.Length>1024*1024)throw new InvalidDataException();
        byte[] len=BitConverter.GetBytes(data.Length);
        Output.Write(len,0,len.Length);Output.Write(data,0,data.Length);Output.Flush();
    }
    static Dictionary<string, object> Parse(string text) {return Json.Deserialize<Dictionary<string,object>>(text);}
    static string Field(Dictionary<string,object> data,string name) {
        object val;return data!=null&&data.TryGetValue(name,out val)?val as string:null;
    }
    static string DescriptorPath() {
#if FENO_CHROME_TEST
        string fixture=Environment.GetEnvironmentVariable("FENO_CHROME_TEST_DESCRIPTOR");
        if(String.IsNullOrEmpty(fixture)||!Path.IsPathRooted(fixture))throw new InvalidDataException();
        return fixture;
#else
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Feno Bridge Chrome PC2","chrome-native-descriptor.json");
#endif
    }
    static Dictionary<string,object> Request(string endpoint, object body) {
        string descriptor=DescriptorPath();
        if(new FileInfo(descriptor).Length>4096)throw new InvalidDataException();
        var info=Parse(File.ReadAllText(descriptor,Utf8));
        int port=Convert.ToInt32(info["port"]); string token=Field(info,"token");
        if(port<1||port>65535||token==null||!System.Text.RegularExpressions.Regex.IsMatch(token,"^[a-f0-9]{64}$"))throw new InvalidDataException();
        var req=(HttpWebRequest)WebRequest.Create("http://127.0.0.1:"+port+endpoint);
        req.Proxy=null;req.AllowAutoRedirect=false;req.Method="POST";req.ContentType="application/json";req.Timeout=5000;req.ReadWriteTimeout=5000;
        req.Headers["Authorization"]="Bearer "+token;
        byte[] payload=Utf8.GetBytes(Json.Serialize(body));req.ContentLength=payload.Length;
        using(var stream=req.GetRequestStream())stream.Write(payload,0,payload.Length);
        using(var response=req.GetResponse())
        using(var stream=response.GetResponseStream())
        using(var reader=new StreamReader(stream,Utf8)) {
            char[] chunk=new char[4096];var result=new StringBuilder();int n;
            while((n=reader.Read(chunk,0,chunk.Length))>0){if(result.Length+n>1024*1024)throw new InvalidDataException();result.Append(chunk,0,n);}
            return Parse(result.ToString());
        }
    }
    static void WriteManifest() {
        string exe=System.Reflection.Assembly.GetExecutingAssembly().Location;
        string manifest=Path.Combine(Path.GetDirectoryName(Path.GetDirectoryName(Path.GetDirectoryName(exe))),"chrome-native-host.json");
        File.WriteAllText(manifest,Json.Serialize(new {name=HostName,description="Feno Bridge PC2 native host",path=exe,type="stdio",allowed_origins=new[]{Origin}}),Utf8);
    }
    static int Main(string[] args) {
        // Registration is invoked only by the installer. Native invocations must supply our exact extension origin.
        if(args.Length==1&&args[0]=="--manifest"){try{WriteManifest();return 0;}catch{return 1;}}
        if(args.Length<1||args[0]!=Origin)return 1;
        string session=Guid.NewGuid().ToString(), raw;
        var reader=new Thread(ReadLoop){IsBackground=true};reader.Start();
        try {
            if(!Inbox.TryTake(out raw,10000))return 1;
            var hello=Parse(raw);string version=Field(hello,"version");
            if(Field(hello,"type")!="hello"||version==null||!System.Text.RegularExpressions.Regex.IsMatch(version,"^\\d+\\.\\d+\\.\\d+$"))return 1;
            var pending=new Dictionary<string,PendingCommand>();
            var pollAt=DateTime.MinValue;
            while(!Closed){
                if(Inbox.TryTake(out raw,50)){
                    var result=Parse(raw);
                    string resultId=Field(result,"id");
                    // A canceled operation may report late; never deliver it to a new request.
                    if(Field(result,"type")=="result"&&resultId!=null&&pending.Remove(resultId)){
                        result["session"]=session;
                        try{Request("/result",result);}catch{}
                    }
                }
                foreach(var entry in new List<KeyValuePair<string,PendingCommand>>(pending)){
                    var now=DateTime.UtcNow;
                    if(now<entry.Value.HeartbeatAt)continue;
                    string id=entry.Key;
                    bool keep=false;
                    try{
                        var heartbeat=Request("/heartbeat",new{session,id});
                        keep=Field(heartbeat,"type")=="continue"&&DateTime.UtcNow<entry.Value.Deadline;
                    }catch{}
                    if(keep){entry.Value.HeartbeatAt=DateTime.UtcNow.AddMilliseconds(250);continue;}
                    pending.Remove(id);Send(new{type="cancel",id});
                }
                if(pending.Count>=MaxInFlight||DateTime.UtcNow<pollAt)continue;
                Dictionary<string,object> command;
                bool userBusy=false,autoResumeBusy=false;
                foreach(var operation in pending.Values){
                    if(operation.Lane=="auto-resume")autoResumeBusy=true;else userBusy=true;
                }
                try{command=Request("/poll",new{session,version,userBusy,autoResumeBusy});}
                catch{pollAt=DateTime.UtcNow.AddSeconds(2);continue;}
                string type=Field(command,"type");
                if(type=="reload"){Send(command);return 0;}
                string commandId=Field(command,"id");
                if(type!="command"||commandId==null||pending.ContainsKey(commandId)){
                    pollAt=DateTime.UtcNow.AddMilliseconds(300);continue;
                }
                var receivedAt=DateTime.UtcNow;
                pending.Add(commandId,new PendingCommand{Lane=Field(command,"lane"),Deadline=receivedAt.AddSeconds(65),HeartbeatAt=receivedAt.AddMilliseconds(250)});
                Send(command);
            }
        }catch{return 1;}
        finally{try{Request("/disconnect",new{session});}catch{}}
        return 0;
    }
}
