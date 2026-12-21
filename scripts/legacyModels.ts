/** Historical reports remain readable. A paid plan must never be converted
 * to a different engine, price or channel on replay. */
export function retiredDispatch(): void {
  throw new Error('旧版派发已停用。仅允许核实额度、期限和零费率后的 HY4 Flash 免费通道。请保留原试次。');
}
