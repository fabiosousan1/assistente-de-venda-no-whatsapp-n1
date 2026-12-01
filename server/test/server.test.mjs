import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {Readable} from 'node:stream';
import {createServer,readJsonBody,MAX_BODY_BYTES} from '../server.mjs';

const EXTENSION_ID='abcdefghijklmnopabcdefghijklmnop';
const APP_TOKEN='a'.repeat(40);
const config={OPENAI_API_KEY:'sk-test-nao-real',OPENAI_MODEL:'modelo-teste',APP_TOKEN,EXTENSION_ID};

// Divide um Buffer em pedaços em posições arbitrárias, inclusive no meio de um caractere UTF-8.
function splitAt(buffer,positions){
 const parts=[];let start=0;
 for(const p of positions){parts.push(buffer.subarray(start,p));start=p}
 parts.push(buffer.subarray(start));
 return parts;
}

async function withServer(fetchImpl,fn){
 const server=createServer({...config,fetchImpl});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const {port}=server.address();
 try{return await fn(port)}finally{server.close();server.closeAllConnections?.()}
}

function post(port,{path='/analyze',headers={},body}){
 return new Promise((resolve,reject)=>{
 const data=typeof body==='string'?Buffer.from(body,'utf8'):body;
 const req=http.request({host:'127.0.0.1',port,path,method:'POST',headers:{
 Origin:'chrome-extension://'+EXTENSION_ID,
 Authorization:'Bearer '+APP_TOKEN,
 'Content-Type':'application/json',
 'Content-Length':data.length,
 ...headers
 }},res=>{
 const chunks=[];
 res.on('data',c=>chunks.push(c));
 res.on('end',()=>resolve({status:res.statusCode,text:Buffer.concat(chunks).toString('utf8')}));
 });
 req.on('error',reject);
 req.end(data);
 });
}

const validAiAnswer={summary:'Resumo',next:'Próxima ação',reply:'Olá, João!',audio:'Roteiro'};
function fakeOpenAI(captured){
 return async(url,init)=>{
 captured.push({url,body:init.body});
 return {ok:true,json:async()=>({output:[{content:[{type:'output_text',text:JSON.stringify(validAiAnswer)}]}]})};
 };
}

test('readJsonBody decodifica UTF-8 dividido entre chunks (acento e emoji)', async()=>{
 const payload={chat:'João: Oi, tudo bem? Quero ação 😀 e ótimo preço ção'};
 const buffer=Buffer.from(JSON.stringify(payload),'utf8');
 // Divide no meio de 'ç' (2 bytes) e no meio do emoji (4 bytes), em posições diferentes.
 const cedilha=buffer.indexOf(Buffer.from('ç','utf8'));
 const emoji=buffer.indexOf(Buffer.from('😀','utf8'));
 assert.ok(cedilha>0 && emoji>0, 'o payload de teste deve conter os caracteres');
 const parts=splitAt(buffer,[cedilha+1,emoji+2]);
 // Confirma que o primeiro pedaço termina no primeiro byte de 'ç' (0xC3), ou seja, o corte quebra o caractere.
 assert.equal(parts[0][parts[0].length-1],0xc3);
 const result=await readJsonBody(Readable.from(parts));
 assert.deepEqual(result.value,payload);
});

test('readJsonBody reporta JSON inválido sem lançar exceção', async()=>{
 const result=await readJsonBody(Readable.from([Buffer.from('{"chat": ')]));
 assert.equal(result.error,'invalid_json');
 assert.equal(result.value,undefined);
});

test('readJsonBody reporta corpo acima do limite em bytes, não em caracteres', async()=>{
 // 'ç' ocupa 2 bytes: 80 mil caracteres = 160 mil bytes, acima do limite de 150 mil bytes.
 const big=Buffer.from(JSON.stringify({chat:'ç'.repeat(80000)}),'utf8');
 assert.ok(big.length>MAX_BODY_BYTES);
 const result=await readJsonBody(Readable.from([big]));
 assert.equal(result.error,'too_large');
});

test('createServer recusa configuração incompleta', ()=>{
 assert.throws(()=>createServer({...config,APP_TOKEN:'curto'}),/Configure \.env/);
 assert.throws(()=>createServer({...config,EXTENSION_ID:'nao-e-um-id'}),/Configure \.env/);
});

test('JSON inválido retorna HTTP 400, não 502', async()=>{
 await withServer(async()=>{throw new Error('a IA não deveria ser chamada')},async port=>{
 const r=await post(port,{body:'{"chat": '});
 assert.equal(r.status,400);
 assert.match(JSON.parse(r.text).error,/JSON inválido/);
 });
});

test('corpo JSON que não é objeto retorna HTTP 400', async()=>{
 await withServer(async()=>{throw new Error('não deveria chamar a IA')},async port=>{
 const r=await post(port,{body:'null'});
 assert.equal(r.status,400);
 });
});

test('erro interno da IA continua retornando 502', async()=>{
 const failing=async()=>({ok:false,json:async()=>({})});
 await withServer(failing,async port=>{
 const r=await post(port,{body:JSON.stringify({chat:'Oi',offers:''})});
 assert.equal(r.status,502);
 });
});

test('/analyze preserva acentos e emojis até a OpenAI', async()=>{
 const captured=[];
 const chat='Cliente: Quero saber o preço da ação, é ótimo 😀';
 await withServer(fakeOpenAI(captured),async port=>{
 const r=await post(port,{body:JSON.stringify({chat,offers:'Consultoria – R$ 297'})});
 assert.equal(r.status,200);
 assert.deepEqual(JSON.parse(r.text),validAiAnswer);
 });
 const sent=JSON.parse(JSON.parse(captured[0].body).input);
 assert.equal(sent.chat,chat);
 assert.equal(sent.offers,'Consultoria – R$ 297');
 assert.equal(JSON.parse(captured[0].body).store,false);
});

test('/analyze com caracteres multibyte no corpo chega íntegro à OpenAI', async()=>{
 const captured=[];
 const chat='Ação ótima: 😀 '.repeat(3000); // ~ 40 mil caracteres, bem abaixo do limite
 const body=Buffer.from(JSON.stringify({chat,offers:'ç'}),'utf8');
 await withServer(fakeOpenAI(captured),async port=>{
 const r=await post(port,{body});
 assert.equal(r.status,200);
 });
 assert.equal(JSON.parse(JSON.parse(captured[0].body).input).chat,chat);
});

test('corpo acima de 150 mil bytes retorna 413', async()=>{
 await withServer(async()=>{throw new Error('não deveria chamar a IA')},async port=>{
 const r=await post(port,{body:JSON.stringify({chat:'a'.repeat(160000),offers:''})});
 assert.equal(r.status,413);
 });
});

test('origem diferente da extensão retorna 403', async()=>{
 await withServer(async()=>{throw new Error('não deveria chamar')},async port=>{
 const r=await post(port,{headers:{Origin:'https://exemplo.com'},body:'{}'});
 assert.equal(r.status,403);
 });
});

test('código de conexão errado retorna 401', async()=>{
 await withServer(async()=>{throw new Error('não deveria chamar')},async port=>{
 const r=await post(port,{headers:{Authorization:'Bearer '+'b'.repeat(40)},body:'{}'});
 assert.equal(r.status,401);
 });
});

// Envia o corpo em pedaços separados por pausas, para que o servidor receba chunks HTTP distintos.
function postInPieces(port,pieces,{keepAliveAgent}={}){
 return new Promise((resolve,reject)=>{
 const req=http.request({host:'127.0.0.1',port,path:'/analyze',method:'POST',agent:keepAliveAgent,headers:{
 Origin:'chrome-extension://'+EXTENSION_ID,
 Authorization:'Bearer '+APP_TOKEN,
 'Content-Type':'application/json'
 }},res=>{
 const chunks=[];
 res.on('data',c=>chunks.push(c));
 res.on('end',()=>resolve({status:res.statusCode,text:Buffer.concat(chunks).toString('utf8')}));
 });
 req.on('error',reject);
 let i=0;
 const next=()=>{
 if(i<pieces.length){req.write(pieces[i++]);setTimeout(next,40)}
 else req.end();
 };
 next();
 });
}

test('UTF-8 dividido entre chunks HTTP reais chega íntegro à OpenAI', async()=>{
 const captured=[];
 const chat='Cliente: ação é ótima 😀 obrigado';
 const buffer=Buffer.from(JSON.stringify({chat,offers:'ç'}),'utf8');
 const cedilha=buffer.indexOf(Buffer.from('ç','utf8'));
 const emoji=buffer.indexOf(Buffer.from('😀','utf8'));
 const pieces=splitAt(buffer,[cedilha+1,emoji+2]);
 await withServer(fakeOpenAI(captured),async port=>{
 const r=await postInPieces(port,pieces);
 assert.equal(r.status,200);
 });
 assert.equal(JSON.parse(JSON.parse(captured[0].body).input).chat,chat);
});

test('após 413 a conexão é encerrada e a requisição seguinte funciona', async()=>{
 const captured=[];
 const agent=new http.Agent({keepAlive:true,maxSockets:1});
 try{
 await withServer(fakeOpenAI(captured),async port=>{
 const big=Buffer.from(JSON.stringify({chat:'a'.repeat(200000),offers:''}),'utf8');
 const pieces=[];for(let i=0;i<big.length;i+=16384)pieces.push(big.subarray(i,i+16384));
 const first=await postInPieces(port,pieces,{keepAliveAgent:agent});
 assert.equal(first.status,413);
 const second=await postInPieces(port,[Buffer.from(JSON.stringify({chat:'oi',offers:''}))],{keepAliveAgent:agent});
 assert.equal(second.status,200);
 });
 }finally{agent.destroy()}
});
