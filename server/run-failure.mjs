export function describeRuntimeFailure(error,events=[]){
  if(error.code==='MODEL_OUTPUT_LIMIT')return `模型达到输出长度限制（${error.message}）。已有内容和执行记录仍保留，可在此线程继续。`;
  if(error.code==='MODEL_RECOVERY_TIMEOUT'){
    const reason=error.recoveryStopReason==='retry-after-exceeds-budget'?'服务端要求的等待时间超过本次恢复预算。':error.recoveryStopReason==='backoff-exceeds-budget'?'剩余恢复时间不足以等待下一次重试。':'已达到本次连接恢复时限。';
    return `模型连接恢复未完成。${reason}${error.attempts?`已尝试 ${error.attempts} 次。`:''}已有文件和执行记录仍保留，可稍后在此线程继续。`;
  }
  if(/(?:\b429\b.*Too Many Requests|rate.?limit)/i.test(error.message||''))return `模型服务拒绝了本次请求，可能触发限流或额度限制（${error.message}）。请检查服务端配额，稍后重试或切换连接。已有文件和执行记录仍保留。`;
  if(error.status>=500&&error.status<=599||error.code==='MODEL_CONNECTION_FAILED'||error.name==='APIConnectionError')return `模型服务暂时不可用（${error.message}）。${error.attempts?`已尝试 ${error.attempts} 次。`:''}已有文件和执行记录仍保留，可稍后在此线程继续。`;
  if(error.code!=='MODEL_REQUEST_TIMEOUT'&&!/request timed out|request timeout/i.test(error.message||''))return error.message;
  const lastModelEvent=[...events].reverse().find(e=>['sdk.model.started','sdk.model.completed'].includes(e.type));
  if(error.code!=='MODEL_REQUEST_TIMEOUT'&&lastModelEvent?.type!=='sdk.model.started')return error.message;
  const attempts=error.attempts?`已尝试 ${error.attempts} 次，每次请求时限 ${error.requestTimeoutMs/1000} 秒。`:'';
  return `等待模型服务回复超时（${error.message}）。${attempts}本次模型请求未返回；可调整连接的请求超时、测试连接，或切换可用连接后在此线程继续。已有文件和执行记录仍保留；超时不代表工程验证失败。`;
}

// Turn-budget exhaustion is resumable; retain the last concrete tool failure.
export function describeRunFailure(error,events=[]){
  const failure=[...events].reverse().find(e=>e.type==='tool.completed'&&(e.data?.result?.error||e.data?.result?.executionSucceeded===false));
  const result=failure?.data?.result;
  const detail=result?.error||(result?.diagnostics||'').split('\n').find(line=>/Cannot fork|Resource temporarily unavailable|Error:|error:/i.test(line));
  return `已达到本轮执行预算（${error.message}）。已有文件、求解记录和会话已保留；可在此线程继续。${detail?` 最近失败的工具：${failure.data.tool}；原因：${String(detail).slice(0,600)}`:''}`;
}
