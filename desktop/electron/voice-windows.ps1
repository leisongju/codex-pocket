$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

try {
    Add-Type -AssemblyName System.Speech, System.Web.Extensions
    $references = @(
        'System.dll'
        [System.Speech.Recognition.SpeechRecognitionEngine].Assembly.Location
        [System.Web.Script.Serialization.JavaScriptSerializer].Assembly.Location
    )

    Add-Type -ReferencedAssemblies $references -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Speech.Recognition;
using System.Threading;
using System.Web.Script.Serialization;

public static class PocketWindowsDictation
{
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private static readonly string Fallback = "可在输入框按 Win+H 使用 Windows 联机语音输入。";

    private static void Emit(Dictionary<string, object> data)
    {
        lock (Json) { Console.WriteLine(Json.Serialize(data)); }
    }

    private static void Error(string message)
    {
        Emit(new Dictionary<string, object> { { "type", "error" }, { "message", message + Fallback } });
    }

    private static void Transcript(string text, bool final)
    {
        Emit(new Dictionary<string, object> { { "type", "transcript" }, { "text", text }, { "final", final } });
    }

    private static RecognizerInfo FindRecognizer(IEnumerable<RecognizerInfo> installed, CultureInfo culture)
    {
        RecognizerInfo languageMatch = null;
        foreach (RecognizerInfo item in installed)
        {
            if (String.Equals(item.Culture.Name, culture.Name, StringComparison.OrdinalIgnoreCase)) return item;
            if (item.Culture.TwoLetterISOLanguageName == culture.TwoLetterISOLanguageName && languageMatch == null)
                languageMatch = item;
        }
        return languageMatch;
    }

    private static string Append(string text, string phrase)
    {
        if (String.IsNullOrWhiteSpace(phrase)) return text;
        return text.Length == 0 ? phrase.Trim() : text + " " + phrase.Trim();
    }

    public static int Run(string locale, bool probe)
    {
        var installed = SpeechRecognitionEngine.InstalledRecognizers();
        bool explicitLocale = !String.IsNullOrWhiteSpace(locale);
        var culture = explicitLocale
            ? CultureInfo.GetCultureInfo(locale.Replace('_', '-'))
            : CultureInfo.CurrentUICulture;
        var recognizer = FindRecognizer(installed, culture);
        if (!explicitLocale && recognizer == null)
            recognizer = FindRecognizer(installed, CultureInfo.CurrentCulture);

        if (probe)
        {
            Emit(new Dictionary<string, object> {
                { "installedRecognizers", installed.Count },
                { "locale", recognizer == null ? null : recognizer.Culture.Name },
            });
            return 0;
        }

        if (installed.Count == 0 || (explicitLocale && recognizer == null))
        {
            Error("当前语言没有可用的本机语音识别引擎。请检查 Windows 已安装的语音识别语言。");
            return 1;
        }

        using (var engine = recognizer != null ? new SpeechRecognitionEngine(recognizer) : new SpeechRecognitionEngine())
        {
            engine.LoadGrammar(new DictationGrammar());
            try { engine.SetInputToDefaultAudioDevice(); }
            catch
            {
                Error("无法连接默认麦克风。请检查 Windows 麦克风权限与声音输入设置。");
                return 1;
            }
            return Listen(engine);
        }
    }

    private static int Listen(SpeechRecognitionEngine engine)
    {
        var gate = new object();
        // The background stdin reader may still be blocked at exit; this helper owns a single session.
        var changed = new AutoResetEvent(false);
        var time = Stopwatch.StartNew();
        string committed = "";
        string partial = "";
        bool completed = false;
        Exception failure = null;
        string command = null;
        long lastMeter = -80;

        engine.SpeechHypothesized += (sender, args) => {
            lock (gate)
            {
                partial = args.Result.Text;
                Transcript(Append(committed, partial), false);
            }
        };
        engine.SpeechRecognized += (sender, args) => {
            lock (gate)
            {
                committed = Append(committed, args.Result.Text);
                partial = "";
                Transcript(committed, false);
            }
        };
        engine.SpeechRecognitionRejected += (sender, args) => {
            lock (gate)
            {
                if (partial.Length == 0) return;
                partial = "";
                Transcript(committed, false);
            }
        };
        engine.AudioLevelUpdated += (sender, args) => {
            lock (gate)
            {
                long now = time.ElapsedMilliseconds;
                if (now - lastMeter < 80) return;
                lastMeter = now;
                double level = Math.Max(0, Math.Min(1, args.AudioLevel / 100.0));
                Emit(new Dictionary<string, object> { { "type", "meter" }, { "level", level } });
            }
        };
        engine.RecognizeCompleted += (sender, args) => {
            lock (gate)
            {
                failure = args.Error;
                completed = true;
                changed.Set();
            }
        };

        engine.RecognizeAsync(RecognizeMode.Multiple);
        Emit(new Dictionary<string, object> { { "type", "state" }, { "state", "listening" } });

        var input = new Thread(() => {
            try
            {
                string line;
                while ((line = Console.ReadLine()) != null)
                {
                    if (line == "cancel") break;
                    if (line != "stop") continue;
                    lock (gate)
                    {
                        command = "stop";
                        changed.Set();
                    }
                }
            }
            catch (System.IO.IOException) { }
            lock (gate)
            {
                command = "cancel";
                changed.Set();
            }
        });
        input.IsBackground = true;
        input.Start();

        bool stopping = false;
        long deadline = 55000;
        while (true)
        {
            changed.WaitOne((int)Math.Max(0, deadline - time.ElapsedMilliseconds));
            string request;
            bool ended;
            Exception error;
            string result;
            lock (gate)
            {
                request = command;
                ended = completed;
                error = failure;
                result = Append(committed, partial);
            }

            if (request == "cancel")
            {
                if (!ended) engine.RecognizeAsyncCancel();
                return 0;
            }
            if (ended)
            {
                if (error != null && !stopping) Error("Windows 本机语音识别已中断。请检查麦克风。");
                Transcript(result, true);
                return error != null && !stopping ? 1 : 0;
            }
            if (stopping && time.ElapsedMilliseconds >= deadline)
            {
                engine.RecognizeAsyncCancel();
                Transcript(result, true);
                return 0;
            }
            if (!stopping && (request == "stop" || time.ElapsedMilliseconds >= deadline))
            {
                stopping = true;
                deadline = time.ElapsedMilliseconds + 2000;
                engine.RecognizeAsyncStop();
            }
        }
    }
}
'@

    exit ([PocketWindowsDictation]::Run($env:CODEX_POCKET_VOICE_LOCALE, $env:CODEX_POCKET_VOICE_PROBE -eq '1'))
} catch {
    [Console]::WriteLine((@{
        type = 'error'
        message = 'Windows 本机听写组件无法启动。请检查已安装的语音识别语言；可在输入框按 Win+H 使用联机语音输入。'
    } | ConvertTo-Json -Compress))
    exit 1
}
