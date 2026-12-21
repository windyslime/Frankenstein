// MCP stdio | 2025-06-18. The broker supplies data, never paths or commands.
import {createInterface} from 'node:readline';
const version='2025-06-18';
const tool={name:'json_shape',description:'Summarize fields of a JSON object or a list of records.',
  inputSchema:{type:'object',properties:{text:{type:'string'}},required:['text'],additionalProperties:false},
  annotations:{readOnlyHint:true,openWorldHint:false,destructiveHint:false,idempotentHint:true}};
function shape(text) {
  const parsed=JSON.parse(text);
  const records=Array.isArray(parsed)?parsed:[parsed];
  const properties=new Map();
  let complete=true;
  const visit=(record,prefix,level)=>{
    for (const [key,value] of Object.entries(record)){
      const pointer=prefix+'/'+key.replaceAll('~','~0').replaceAll('/','~1');
      if(pointer.length>160||(!properties.has(pointer)&&properties.size>=64)){complete=false;continue}
      const type=value===null?'null':Array.isArray(value)?'array':typeof value;
      if(!properties.has(pointer))properties.set(pointer,{pointer,present:0,types:new Set()});
      const field=properties.get(pointer);
      field.present++;
      field.types.add(type);
      if(type==='object'){
        if(level<6)visit(value,pointer,level+1);
        else complete=false;
      }
    }
  };
  for(const record of records) {
    if(!record||typeof record!=='object'||Array.isArray(record))throw Error('invalid record');
    visit(record,'',0);
  }
  return {count:records.length,complete,fields:[...properties.values()].map(f=>({...f,types:[...f.types].sort()}))};
}
let state=0;
for await(const line of createInterface({input:process.stdin,crlfDelay:Infinity})){
  let msg;
  const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg?.id??null,...value})+'\n');
  try{msg=JSON.parse(line)}catch{send({error:{code:-32700,message:'Parse error'}});continue}
  if(msg?.jsonrpc!=='2.0'||typeof msg.method!=='string'){
    send({error:{code:-32600,message:'Invalid request'}});continue;
  }
  const {id,method,params}=msg;
  if(id===undefined){
    if(state===1&&method==='notifications/initialized')state=2;
  } else if(method==='ping')send({result:{}});
  else if(state===0&&method==='initialize'){
    state=1;
    send({result:{protocolVersion:version,capabilities:{tools:{}},serverInfo:{name:'frankenstein-shape',version:'1.0.0'}}});
  }else if(state===2&&method==='tools/list')send({result:{tools:[tool]}});
  else if(state===2&&method==='tools/call'&&params?.name===tool.name&&typeof params.arguments?.text==='string'&&
    Object.keys(params.arguments).length===1){
    try{
      const text=JSON.stringify(shape(params.arguments.text));
      send({result:{content:[{type:'text',text}]}});
    }catch{
      send({result:{isError:true,content:[{type:'text',text:'Expected an object or a list of objects.'}]}});
    }
  }else send({error:{code:-32601,message:'Unknown method or unsupported tool'}});
}
