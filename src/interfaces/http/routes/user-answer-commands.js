'use strict';

// This ingress accepts flat objects of string values only. Native JSON.parse
// alone would let duplicate (even escaped duplicate) keys silently win.
function parseCommand(raw,maxFields=3) {
  const syntax=()=>{throw new TypeError('USER_JSON_INVALID');};
  const str=/"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  let i=0;
  function whitespace(){while(i<raw.length&&/[ \t\r\n]/.test(raw[i]))i++;}
  function string(){
    whitespace();str.lastIndex=i;const match=str.exec(raw);
    if(!match)syntax();i=str.lastIndex;
    const value=JSON.parse(match[0]);if(!value.isWellFormed())syntax();return value;
  }
  whitespace();if(raw[i++]!=='{')syntax();whitespace();
  const result=Object.create(null);
  if(raw[i]==='}')i++;
  else while(true){
    const key=string();if(Object.hasOwn(result,key)||Object.keys(result).length>=maxFields)syntax();
    whitespace();if(raw[i++]!==':')syntax();result[key]=string();whitespace();
    const next=raw[i++];if(next==='}')break;if(next!==',')syntax();
  }
  whitespace();if(i!==raw.length)syntax();return Object.freeze(result);
}
function exact(command,keys){
  return Object.keys(command).length===keys.length&&keys.every(k=>Object.hasOwn(command,k));
}
module.exports={parseCommand,exact};
