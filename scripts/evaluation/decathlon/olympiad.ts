import { runWorkBatch } from '../../../server/workBatch';
import { hash, type Team } from './session';
import { instructions, readPublic, remaining, trackTeam, understand, unitLog } from './process';

export const mathProtocol='只读题面和每题对应文件，只写中文证明。禁止运行任何程序、数学软件、脚本、计算或检验命令，所有数学内容均来自内部团队的独立纸笔推理。系统只负责整理文件、传递文本和计时。';
interface Essay { text:string; feedback:string; accepted:boolean }
export function answerText(text:string){
  return text.trim().replace(/^\x60{3}(?:markdown|md)?\s*\n([\s\S]+)\n\x60{3}$/i,'$1').trim()+'\n';
}
interface Item {id:string;i:number;file:string;question:string;inputHash:string}
export function order(items:Item[],plan:string){
  const line=plan.split('\n').reverse().find(l=>l.startsWith('ORDER '));
  const numbers=line?.slice(6).match(/\d+/g)?.map(Number)??[];
  const priority=Array.from(new Set(numbers)).filter(n=>items.some(t=>t.i===n));
  return priority.map(n=>items.find(t=>t.i===n)!).concat(items.filter(t=>!priority.includes(t.i)));
}
export async function runOlympiad(team:Team) {
  const items=Array.from({length:24},(_,k)=>{
    const i=k+1;
    const number=String(i).padStart(2,'0');
    const file='第'+number+'题.md';
    const question=readPublic(team,file);
    return {id:'problem-'+number,i,file,question,inputHash:hash(team.prompt+question)};
  });
  const plan=await understand(team,mathProtocol+'\n全部题目\n'+items.map(t=>t.question).join('\n'),
    '通读全卷，按预期可完整证明程度排序，每题可给一句关键切入点，避免长推导。最后单独一行写 ORDER 加上 24 个题号，以空格隔开。');
  const queue=order(items,plan);
  const extra=trackTeam(team);
  const ideas=new Map<string,string>();
  const executing='你是竞赛数学解题者，只用纸笔推理。不使用任何程序或计算工具。只给应该写入本题答案文件的最终正文，中文 Markdown 加 LaTeX，先结论再证明。不写题目、不写个人思考记录、评分预测或用时。补齐每个必要方向和边界，无法完成时提交严格成立的非平凡部分结果并明确尚缺之处，绝不填充虚假论证。';
  const review='以高标准竞赛阅卷人的身份进行匿名内部审查，不打分，不得调用任何工具。逐个检查最终结论、覆盖性、必要性、充分性、极值取到及主引理，检查是否以枚举式敷衍求值。不因选择不同解法而排斥。只有完整可靠时才认可。首行严格填 KEEP（保留旧版）或 TAKE（改用新版），空格加 PASS（无实质缺口）或 FIX（仍待修复）。随后列出影响证明的具体问题及最有希望的修补建议，精简。';
  team.report({event:'schedule',units:queue.map(t=>t.i)});
  try {
    await runWorkBatch<Item,Essay>({units:queue,workers:4,maxAttempts:4,signal:team.signal,
      open:team.open,admit:(_,attempt)=>team.remaining()>(attempt===1?50000:100000),store:unitLog(team),
      async inspect(item,attempt,prior) {
        const previous=prior.at(-1)?.value;
        const brief=[instructions(team,mathProtocol),team.statement,item.question].join('\n');
        const prompt=[brief,'团队规划摘要，仅作建议，须独立验证',plan,
          previous?'原有证明及缺口\n'+previous.text+'\n'+previous.feedback+'\n从根因重做有问题的环节或换证法，给完整替代稿。':'',
          ideas.get(item.id)??'',remaining(team)].join('\n');
        const draft=answerText(await team.dispatch({role:'right_arm',operation:'execute/'+item.id+'/'+attempt,
          system:executing,prompt}));
        const output='答案/'+item.file;
        if(!previous)team.write(output,draft);
        if(team.remaining()<35000)return {settled:true,value:previous??{text:draft,accepted:false,feedback:''}};
        const audit=await team.dispatch({role:'torso',operation:'blind/'+item.id+'/'+attempt,system:review,
          prompt:[brief,'旧版',previous?.text??'无旧版，首项填 TAKE','新版',draft].join('\n')});
        const decision=/^(KEEP|TAKE)\s+(PASS|FIX)\b/.exec(audit.trim());
        const take=!previous||decision?.[1]==='TAKE';
        const accepted=!!decision&&decision[2]==='PASS'&&(decision[1]!=='KEEP'||!!previous);
        const text=take?draft:previous!.text;
        if(previous&&take)team.write(output,text);
        team.report({event:'blind-selection',id:item.id,attempt,take,accepted,selection:hash(text)});
        if(!accepted&&attempt===1&&team.remaining()>130000){
          extra.schedule(team.dispatch({role:'left_arm',operation:'assist/'+item.id,
            system:'作为独立辅助解题者，寻找不同证明路径或能排除核心反例的严格论证。只给可用的引理、明确结论和论证，不复述无效尝试，不调用任何工具。',
            prompt:[brief,'待修补的证明',text,'漏洞',audit].join('\n')}).then(s=>{ideas.set(item.id,s);}));
        }
        return {settled:accepted,value:{text,feedback:audit,accepted}};
      }});
  }finally {await extra.settle();}
}
