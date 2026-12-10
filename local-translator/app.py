from __future__ import annotations
import os, re, sqlite3, threading, uuid, time
from datetime import datetime, timezone
from pathlib import Path
import torch
from document_formats import extract_package_segments, render_package, package_output_extension, split_preserving_segment
from fastapi import FastAPI, BackgroundTasks, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse
from transformers import AutoModelForSeq2SeqLM, MBart50TokenizerFast

ROOT=Path(__file__).resolve().parent
DATA=Path(os.environ.get("MIRROR_TRANSLATOR_DATA",ROOT/"data"))
JOBS=DATA/"jobs"; DB=DATA/"jobs.sqlite3"
MODEL_NAME=os.environ.get("MBART_MODEL","facebook/mbart-large-50-many-to-many-mmt")
MAX_UPLOAD=int(os.environ.get("MAX_UPLOAD_BYTES",str(100*1024*1024)))
CHUNK_LIMIT=int(os.environ.get("MAX_CHUNK_CHARS","650"))
LANGUAGES={
"af_ZA":"Afrikaans","ar_AR":"العربية","az_AZ":"Azerbaijani","bn_IN":"বাংলা","cs_CZ":"Čeština","de_DE":"Deutsch",
"en_XX":"English","es_XX":"Español","et_EE":"Eesti","fa_IR":"فارسی","fi_FI":"Suomi","fr_XX":"Français",
"gu_IN":"ગુજરાતી","he_IL":"עברית","hi_IN":"हिन्दी","hr_HR":"Hrvatski","id_ID":"Bahasa Indonesia","it_IT":"Italiano",
"ja_XX":"日本語","ka_GE":"ქართული","kk_KZ":"Қазақша","km_KH":"ខ្មែរ","ko_KR":"한국어","lt_LT":"Lietuvių",
"lv_LV":"Latviešu","mk_MK":"Македонски","ml_IN":"മലയാളം","mn_MN":"Монгол","mr_IN":"मराठी","my_MM":"မြန်မာ",
"ne_NP":"नेपाली","nl_XX":"Nederlands","pl_PL":"Polski","ps_AF":"پښتو","pt_XX":"Português","ro_RO":"Română",
"ru_RU":"Русский","si_LK":"සිංහල","sl_SI":"Slovenščina","sv_SE":"Svenska","sw_KE":"Kiswahili","ta_IN":"தமிழ்",
"te_IN":"తెలుగు","th_TH":"ไทย","tl_XX":"Filipino","tr_TR":"Türkçe","uk_UA":"Українська","vi_VN":"Tiếng Việt",
"xh_ZA":"isiXhosa","zh_CN":"中文","gl_ES":"Galego"}
app=FastAPI(title="Mirror Local mBART Translator",version="1.0.0")
app.add_middleware(CORSMiddleware,allow_origins=["http://127.0.0.1:8765","http://localhost:8765","https://lina1209.github.io"],allow_methods=["GET","POST","OPTIONS"],allow_headers=["Content-Type"])
model=None; tokenizer=None; device_name=None
model_lock=threading.Lock(); active=set(); active_lock=threading.Lock(); cancellations={}

def stamp(): return datetime.now(timezone.utc).isoformat()
def db_connect():
    DATA.mkdir(parents=True,exist_ok=True)
    conn=sqlite3.connect(DB,timeout=30); conn.row_factory=sqlite3.Row; conn.execute("PRAGMA journal_mode=WAL"); return conn
def init_db():
    with db_connect() as conn:
        conn.executescript("""CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,filename TEXT NOT NULL,src TEXT NOT NULL,dst TEXT NOT NULL,status TEXT NOT NULL,total INTEGER NOT NULL,created TEXT NOT NULL,updated TEXT NOT NULL,error TEXT);
        CREATE TABLE IF NOT EXISTS chunks(job TEXT NOT NULL,n INTEGER NOT NULL,source TEXT NOT NULL,translated TEXT,status TEXT NOT NULL DEFAULT 'pending',error TEXT,locator TEXT,part_index INTEGER NOT NULL DEFAULT 0,join_before TEXT NOT NULL DEFAULT '',wrap_prefix TEXT NOT NULL DEFAULT '',wrap_suffix TEXT NOT NULL DEFAULT '',PRIMARY KEY(job,n));""")
        for column, definition in (("locator", "TEXT"), ("part_index", "INTEGER NOT NULL DEFAULT 0"), ("join_before", "TEXT NOT NULL DEFAULT ''"), ("wrap_prefix", "TEXT NOT NULL DEFAULT ''"), ("wrap_suffix", "TEXT NOT NULL DEFAULT ''")):
            try: conn.execute(f"ALTER TABLE chunks ADD COLUMN {column} {definition}")
            except sqlite3.OperationalError: pass
        conn.execute("UPDATE jobs SET status='queued',updated=? WHERE status='running'",(stamp(),))

def split_text(text,limit=CHUNK_LIMIT):
    if limit<100: raise ValueError("Chunk limit must be at least 100.")
    result=[]; current=""
    for paragraph in re.split(r"\n\s*\n",text):
        sentences=re.split(r"(?<=[.!?。！？…])\s+",paragraph.strip())
        for sentence in sentences:
            sentence=sentence.strip()
            if not sentence: continue
            if len(sentence)>limit:
                if current: result.append(current.strip()); current=""
                result.extend(sentence[i:i+limit] for i in range(0,len(sentence),limit))
            elif not current: current=sentence
            elif len(current)+1+len(sentence)<=limit: current+=" "+sentence
            else: result.append(current.strip()); current=sentence
        if current and len(current)<limit-2: current+="\n\n"
    if current.strip(): result.append(current.strip())
    return result

def load_model():
    global model,tokenizer,device_name
    with model_lock:
        if model is not None: return tokenizer,model,device_name
        device="cuda" if torch.cuda.is_available() else ("mps" if getattr(torch.backends,"mps",None) and torch.backends.mps.is_available() else "cpu")
        dtype=torch.float16 if device=="cuda" else torch.float32
        tok=MBart50TokenizerFast.from_pretrained(MODEL_NAME)
        mdl=AutoModelForSeq2SeqLM.from_pretrained(MODEL_NAME,torch_dtype=dtype).to(device)
        mdl.eval(); tokenizer=tok; model=mdl; device_name=device
        return tokenizer,model,device_name

def translate_chunk(text,src,dst):
    tok,mdl,device=load_model(); tok.src_lang=src
    inputs=tok(text,return_tensors="pt",truncation=False)
    if inputs["input_ids"].shape[1]>1024: raise RuntimeError("Фрагмент превышает лимит mBART-50 в 1024 токена. Уменьшите MAX_CHUNK_CHARS и повторите перевод.")
    inputs={k:v.to(device) for k,v in inputs.items()}
    with torch.inference_mode():
        output=mdl.generate(**inputs,forced_bos_token_id=tok.lang_code_to_id[dst],max_new_tokens=1024,num_beams=4)
    return tok.batch_decode(output,skip_special_tokens=True)[0].strip()

def snapshot(job_id):
    with db_connect() as conn:
        job=conn.execute("SELECT * FROM jobs WHERE id=?",(job_id,)).fetchone()
        if not job: raise HTTPException(404,"Задача не найдена.")
        stats=conn.execute("SELECT SUM(status='done') done,SUM(status='failed') failed FROM chunks WHERE job=?",(job_id,)).fetchone()
        done=int(stats["done"] or 0); failed=int(stats["failed"] or 0); total=int(job["total"])
        return {"id":job["id"],"filename":job["filename"],"status":job["status"],"source_lang":job["src"],"target_lang":job["dst"],"total_chunks":total,"completed_chunks":done,"failed_chunks":failed,"progress":round(done*100/total,1) if total else 100,"error":job["error"]}
def set_status(job,status,error=None):
    with db_connect() as conn: conn.execute("UPDATE jobs SET status=?,error=?,updated=? WHERE id=?",(status,error,stamp(),job))

def run_job(job_id):
    with active_lock:
        if job_id in active: return
        active.add(job_id)
    cancel=cancellations.setdefault(job_id,threading.Event())
    try:
        set_status(job_id,"running")
        with db_connect() as conn:
            job=conn.execute("SELECT * FROM jobs WHERE id=?",(job_id,)).fetchone()
            rows=conn.execute("SELECT n,source FROM chunks WHERE job=? AND status!='done' ORDER BY n",(job_id,)).fetchall()
        for row in rows:
            if cancel.is_set(): set_status(job_id,"cancelled"); return
            error=None
            for attempt in range(3):
                try:
                    translated=translate_chunk(row["source"],job["src"],job["dst"])
                    if not translated: raise RuntimeError("Модель вернула пустой фрагмент.")
                    with db_connect() as conn:
                        conn.execute("UPDATE chunks SET translated=?,status='done',error=NULL WHERE job=? AND n=?",(translated,job_id,row["n"]))
                        conn.execute("UPDATE jobs SET updated=? WHERE id=?",(stamp(),job_id))
                    error=None; break
                except Exception as exc:
                    error=str(exc)
                    if attempt<2: time.sleep(2**attempt)
            if error:
                with db_connect() as conn: conn.execute("UPDATE chunks SET status='failed',error=? WHERE job=? AND n=?",(error[:1000],job_id,row["n"]))
        with db_connect() as conn:
            failed=conn.execute("SELECT COUNT(*) FROM chunks WHERE job=? AND status='failed'",(job_id,)).fetchone()[0]
            pending=conn.execute("SELECT COUNT(*) FROM chunks WHERE job=? AND status!='done'",(job_id,)).fetchone()[0]
        if not failed and not pending:
            with db_connect() as conn:
                job=conn.execute("SELECT filename FROM jobs WHERE id=?",(job_id,)).fetchone()
                rows=conn.execute("SELECT translated,locator,part_index,join_before,wrap_prefix,wrap_suffix FROM chunks WHERE job=? ORDER BY n",(job_id,)).fetchall()
            ext=package_output_extension(job["filename"])
            if ext not in {".txt",".text",".md"}:
                grouped={}
                for row in rows:
                    if row["locator"]: grouped.setdefault(row["locator"],[]).append(row)
                rendered={}
                for key, values in grouped.items():
                    values.sort(key=lambda item: item["part_index"])
                    first, last = values[0], values[-1]
                    rendered[key] = (first["wrap_prefix"] or "") + (first["translated"] or "") + "".join((item["join_before"] or "") + (item["translated"] or "") for item in values[1:]) + (last["wrap_suffix"] or "")
                render_package(JOBS/f"{job_id}.source{ext}",JOBS/f"{job_id}.translated{ext}",ext,rendered)
        set_status(job_id,"failed" if failed or pending else "completed","Некоторые фрагменты не переведены. Нажмите «Продолжить»." if failed or pending else None)
    except Exception as exc: set_status(job_id,"failed",str(exc)[:1000])
    finally:
        with active_lock: active.discard(job_id)

@app.on_event("startup")
def startup():
    init_db()
    with db_connect() as conn: pending=[r[0] for r in conn.execute("SELECT id FROM jobs WHERE status IN ('queued','running')")]
    for job_id in pending: threading.Thread(target=run_job,args=(job_id,),daemon=True).start()

@app.get("/",response_class=HTMLResponse)
def home(): return (ROOT/"web"/"index.html").read_text(encoding="utf-8")
@app.get("/api/health")
def health(): return {"ok":True,"service":"mirror-local-mbart","model":MODEL_NAME,"model_loaded":model is not None,"device":device_name}
@app.get("/api/languages")
def languages(): return {"languages":[{"code":k,"name":v} for k,v in LANGUAGES.items()]}
@app.post("/api/jobs")
async def create_job(background:BackgroundTasks,file:UploadFile=File(...),source_lang:str=Form("en_XX"),target_lang:str=Form("ru_RU")):
    if source_lang not in LANGUAGES or target_lang not in LANGUAGES: raise HTTPException(400,"Выберите язык из списка mBART-50.")
    if source_lang==target_lang: raise HTTPException(400,"Исходный и целевой языки должны различаться.")
    filename=Path(file.filename or "document.txt").name
    ext=package_output_extension(filename)
    if ext not in {".txt",".text",".md",".docx",".epub",".fb2",".fb2.zip"}: raise HTTPException(415,"Поддерживаются TXT, Markdown, DOCX, EPUB, FB2 и FB2.ZIP. PDF пока не включён: для него требуется отдельная обработка страниц.")
    raw=await file.read(MAX_UPLOAD+1)
    if len(raw)>MAX_UPLOAD: raise HTTPException(413,"Файл превышает допустимые 100 МБ.")
    job_id=uuid.uuid4().hex; JOBS.mkdir(parents=True,exist_ok=True)
    source_path=JOBS/f"{job_id}.source{ext}"
    source_path.write_bytes(raw)
    if ext in {".txt",".text",".md"}:
        try: source_text=raw.decode("utf-8-sig")
        except UnicodeDecodeError: raise HTTPException(400,"Сохраните файл в кодировке UTF-8.")
        if not source_text.strip(): raise HTTPException(400,"Файл пустой.")
        parts=[{"text":piece,"locator":None} for piece in split_text(source_text)]
    else:
        try: segments=extract_package_segments(source_path,ext)
        except Exception as exc: raise HTTPException(400,f"Не удалось разобрать документ: {exc}")
        parts=[]
        for segment in segments:
            for part_index, piece in enumerate(split_preserving_segment(segment["text"], CHUNK_LIMIT)):
                parts.append({"text":piece["text"],"locator":segment["locator"],"part_index":part_index,"join_before":piece["join_before"],"wrap_prefix":piece["prefix"],"wrap_suffix":piece["suffix"]})
    if not parts: raise HTTPException(400,"В файле не найден текст для перевода.")
    with db_connect() as conn:
        conn.execute("INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?)",(job_id,filename,source_lang,target_lang,"queued",len(parts),stamp(),stamp(),None))
        conn.executemany("INSERT INTO chunks(job,n,source,status,locator,part_index,join_before,wrap_prefix,wrap_suffix) VALUES(?,?,?,'pending',?,?,?,?,?)",[(job_id,i,p["text"],p.get("locator"),p.get("part_index",0),p.get("join_before",""),p.get("wrap_prefix",""),p.get("wrap_suffix","")) for i,p in enumerate(parts)])
    background.add_task(run_job,job_id); return snapshot(job_id)

@app.get("/api/jobs")
def list_jobs():
    with db_connect() as conn:
        ids=[row[0] for row in conn.execute("SELECT id FROM jobs ORDER BY created DESC LIMIT 30")]
    return {"jobs":[snapshot(job_id) for job_id in ids]}

@app.get("/api/jobs/{job_id}")
def get_job(job_id:str): return snapshot(job_id)
@app.post("/api/jobs/{job_id}/resume")
def resume_job(job_id:str,background:BackgroundTasks):
    current=snapshot(job_id)
    if current["status"]=="completed": return current
    with db_connect() as conn: conn.execute("UPDATE chunks SET status='pending',error=NULL WHERE job=? AND status='failed'",(job_id,))
    cancellations[job_id]=threading.Event(); set_status(job_id,"queued"); background.add_task(run_job,job_id); return snapshot(job_id)
@app.post("/api/jobs/{job_id}/cancel")
def cancel_job(job_id:str):
    snapshot(job_id); cancellations.setdefault(job_id,threading.Event()).set(); return {"ok":True}
@app.get("/api/jobs/{job_id}/download")
def download_job(job_id:str):
    job=snapshot(job_id)
    if job["status"]!="completed": raise HTTPException(409,"Перевод ещё не завершён.")
    ext=package_output_extension(job["filename"])
    path=JOBS/f"{job_id}.translated{ext}"
    if ext in {".txt",".text",".md"}:
        with db_connect() as conn: rows=conn.execute("SELECT translated FROM chunks WHERE job=? ORDER BY n",(job_id,)).fetchall()
        path.write_text("\n\n".join(r["translated"] or "" for r in rows),encoding="utf-8")
    media={".docx":"application/vnd.openxmlformats-officedocument.wordprocessingml.document",".epub":"application/epub+zip",".fb2":"application/xml",".fb2.zip":"application/zip",".md":"text/markdown",".txt":"text/plain",".text":"text/plain"}.get(ext,"application/octet-stream")
    return FileResponse(path,media_type=media,filename=Path(job["filename"]).stem+"-translated"+ext)
