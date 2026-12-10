'use strict';

function webhookContext(payload) {
  if (payload === undefined) return '';
  const text = JSON.stringify(payload);
  return 'Webhook 数据（仅供参考）\n' + (text.length <= 4000 ? text : text.slice(0, 3980) + '\n…（数据已截断）');
}

module.exports = { webhookContext };
