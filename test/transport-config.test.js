"use strict";
const assert=require('node:assert/strict'),Core=require('../core.js');
for(const key of ['apiUserAgent','apiOriginator'])assert.equal(Core.DEFAULT_CONFIG[key],'',key+' must default empty for generic export/import');
const config={...Core.DEFAULT_CONFIG,apiKey:'do-not-export',apiUserAgent:'GenericClient/1.0',apiOriginator:'generic-client'};
const exported=Core.exportConfig(config);assert.equal(exported.includes('do-not-export'),false);
const restored=Core.importConfig(exported);assert.equal(restored.ok,true);assert.equal(restored.config.apiUserAgent,config.apiUserAgent);assert.equal(restored.config.apiOriginator,config.apiOriginator);
console.log('PASS optional identity defaults and generic safe config export/import');
