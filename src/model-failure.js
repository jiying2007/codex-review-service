'use strict';

const categories = new Map([
  ['ECODEX_AUTH','authentication'], ['ECODEXAUTH','authentication'],
  ['ECODEX_CREDENTIAL','authentication'], ['ECODEX_MODEL','model_unavailable'],
  ['MODEL_UNAVAILABLE','model_unavailable'],
  ['ECODEX_RATE_LIMIT','rate_limit'], ['ECODEX_DNS','connection'],
  ['ECODEX_TLS','connection'], ['ECODEX_CONNECT','connection'],
  ['ECODEX_REQUEST_TIMEOUT','timeout'], ['ECODEXTIMEOUT','timeout'],
  ['ERUNNERTIMEOUT','timeout'], ['ECODEXSCHEMA','structured_output'],
  ['ECODEXOUTPUT','structured_output'], ['ECODEXVERSION','runtime'],
  ['ECODEXNOTFOUND','runtime'], ['ERUNNERBUSY','runner'],
  ['ERUNNERREQUEST','runner'], ['ERUNNERCONTRACT','runner'],
  ['ERUNNEROUTPUT','runner'], ['ERUNNER','runner'],
  ['ECANCELLED','cancelled'], ['ESUPERSEDED','cancelled'],
  ['ESHUTDOWN','cancelled'], ['EJOBTIMEOUT','timeout']
]);

function modelFailureDetails(error, usageKnown) {
  const rawCode = error?.code;
  const processCode=typeof rawCode==='number'?rawCode:error?.cause?.code;
  const exitCode = Number.isInteger(processCode) && processCode >= 1 && processCode <= 255 ? processCode : null;
  const recognized = categories.get(rawCode);
  return Object.freeze({
    phase: 'model',
    category: recognized || (exitCode === null ? 'unknown' : 'process_exit'),
    code: recognized ? rawCode : exitCode === null ? 'EMODEL' : 'ECODEX_PROCESS_EXIT',
    exitCode,
    usageKnown: Boolean(usageKnown)
  });
}

module.exports = {modelFailureDetails};
