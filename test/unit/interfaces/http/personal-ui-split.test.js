'use strict';

// Frozen source contract for the mechanical split of personal/ui.js.
// Base: c92540945a00a3e17be6a3bde99fafcc14f85bb7
// ui.js SHA-256: 6558cc7ca79939cb96bce040e03d5b9b6efdee545f4473d523d4681d97053aa0
// Offsets are UTF-16 source offsets relative to each original declaration.
// They were derived from parsed references resolved to the original IIFE
// bindings, not text matches. Literal text, property keys, local shadowing,
// comments and whitespace must not be normalized. No parser dependency or
// Git history is needed when CI runs this test. Do not regenerate the frozen
// table during the split; a behavior change requires a separate review.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const directory = path.resolve(__dirname, '../../../../src/interfaces/http/personal');
const digest = text => createHash('sha256').update(text).digest('hex');
const state = [
  [
    "lang",
    "'ar'"
  ],
  [
    "theme",
    "matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'"
  ],
  [
    "account",
    "undefined"
  ],
  [
    "csrf",
    "undefined"
  ],
  [
    "tag",
    "undefined"
  ],
  [
    "initTag",
    "undefined"
  ],
  [
    "taskTag",
    "undefined"
  ],
  [
    "rows",
    "undefined"
  ],
  [
    "conv",
    "undefined"
  ],
  [
    "tasks",
    "undefined"
  ],
  [
    "total",
    "undefined"
  ],
  [
    "offset",
    "undefined"
  ],
  [
    "checklist",
    "undefined"
  ],
  [
    "dayDate",
    "undefined"
  ],
  [
    "taskNotice",
    "undefined"
  ],
  [
    "limited",
    "undefined"
  ],
  [
    "chats",
    "undefined"
  ],
  [
    "cursor",
    "undefined"
  ],
  [
    "draft",
    "undefined"
  ],
  [
    "mode",
    "undefined"
  ],
  [
    "when",
    "undefined"
  ],
  [
    "view",
    "undefined"
  ],
  [
    "unknown",
    "undefined"
  ],
  [
    "truncated",
    "undefined"
  ],
  [
    "running",
    "false"
  ],
  [
    "pendingIntent",
    "null"
  ],
  [
    "activeTodayWrite",
    "null"
  ],
  [
    "timer",
    "undefined"
  ],
  [
    "epoch",
    "0"
  ],
  [
    "installEvent",
    "undefined"
  ],
  [
    "library",
    "undefined"
  ],
  [
    "editing",
    "undefined"
  ],
  [
    "filterText",
    "undefined"
  ]
];
const legacyState = [
  {
    "anchor": "let lang",
    "length": 99,
    "sha256": "0e13cec317318aaab667d2ca3178f82b8005dc8f3df3b5814d5f5a5322b0c842"
  },
  {
    "anchor": "let account,\n",
    "length": 260,
    "sha256": "9779de95c436fb8f78ba9e71f784f98f94673c52a3d70b8540c83b4a3b32f2eb"
  },
  {
    "anchor": "let running",
    "length": 119,
    "sha256": "efe5dbd6821fda2fc596d8ab59971b215ed008435010062bc467a060daaa4280"
  },
  {
    "anchor": "let library,",
    "length": 33,
    "sha256": "0c0e46dd8c46aa314b2cdb70a2cad48b01264d74aeede3a935496573e44868f1"
  }
];
// name, exact declaration anchor, original length, hash, permitted insertions
const sections = [
  ["t","const t =",48,"f589e0f716e7b33ded03a3a667f5cc3cff3ad24070e7add018bf5bf396cb0856",[[23,"S."]]],
  ["h","const h =",168,"1ea47ad5cf990dab824842827d624ed6a42560771fa186804997ed1724e4cd7e",[]],
  ["icon","const icon =",259,"c3c0735ac9afbdd389cafebaaa37a7a52952c594c1f0c54e7ee2c7b29ba71511",[]],
  ["B","const B =",135,"c93aecd324116c5f8c81d07ee96d41862aec5050254484ab887f9c284d2ba286",[]],
  ["ib","const ib =",144,"e625a08bc5ad0b639b8a40bf0d578304321e383fe5078a5ab6ab2f723b451139",[[58,"ctx."],[65,"ctx."],[111,"ctx."],[131,"ctx."]]],
  ["titlemark","const titlemark =",63,"d4e4aa4b8d0feabdf9bc6e0891f639616d0311c009f47958f449ea24c3706dd3",[]],
  ["wrap","const wrap =",41,"5f9a30dc575e244b2f68f9693fd0591c22d04ef300302358e734c35d9f2d0b11",[[28,"ctx."]]],
  ["dateShort","const dateShort =",177,"ec6298477286c0b31412446c0c1a403f90158e3ffabafec3e0c98dd6888c808f",[[56,"ctx."]]],
  ["download","function download(",302,"590da41451197a6b456f57c0282a4463b3f5ec910470f987829300f7c17f4ef0",[]],
  ["clearSpace","function clearSpace(",88,"66895e0287c48e14016350ebccd2eb474b8c0b9d890f4fe7950b891edefe366e",[[28,"S."],[48,"S."],[68,"S."]]],
  ["showWorkspace","async function showWorkspace(",187,"1f6cd36e5ca5c5197fffff31ac8c02545b89251cfdc7e01f5d348e340d54cc1a",[[56,"ctx."],[89,"S."],[109,"S."],[130,"S."],[150,"S."],[174,"ctx."]]],
  ["editor","function editor(",297,"7fc70667b72415d6abcbe1d0cf250ef53c77b11d427d2b81b95fecf590589c73",[[33,"S."],[187,"S."],[211,"ctx."],[249,"S."]]],
  ["selectedFile","function selectedFile(",124,"21849a90dcc5df5c7f3ccc80c9993330852be6bdd1697383eb611e276ad64dd2",[[55,"S."]]],
  ["saveFile","async function saveFile(",1476,"7c960308155233d1bbecb6080eed79f6d02e7338d16d42e1f675cd4456e79749",[[92,"S."],[120,"S."],[157,"ctx."],[221,"ctx."],[337,"ctx."],[353,"ctx."],[418,"ctx."],[649,"ctx."],[664,"ctx."],[719,"ctx."],[730,"ctx."],[878,"ctx."],[896,"ctx."],[1112,"ctx."],[1130,"ctx."],[1321,"S."],[1366,"ctx."],[1386,"ctx."],[1407,"ctx."],[1414,"ctx."]]],
  ["folded","const folded =",124,"488fff2f234a2f7cc9d24d3f6af00dcce720996ea83519af5d64b06b6a620e5b",[]],
  ["filterLibrary","function filterLibrary(",386,"57a6a1c5b3116e9af5e74cd2880b04bf45c9f46ccdb8d2d55a18ef8e02a91a8d",[[45,"ctx."],[52,"S."],[176,"S."],[244,"ctx."]]],
  ["workspace","function workspace(",2996,"24eff1087e1f5eef5274b2f4ec770b75e2b03bbdf16f22cb2f084a0fc5d22646",[[31,"S."],[74,"S."],[106,"S."],[184,"S."],[197,"ctx."],[229,"ctx."],[262,"ctx."],[283,"ctx."],[355,"ctx."],[469,"ctx."],[471,"S."],[507,"ctx."],[633,"ctx."],[635,"S."],[696,"S."],[811,"ctx."],[841,"ctx."],[855,"ctx."],[883,"ctx."],[981,"ctx."],[1013,"ctx."],[1051,"S."],[1064,"ctx."],[1087,"ctx."],[1159,"ctx."],[1378,"ctx."],[1417,"ctx."],[1446,"ctx."],[1510,"ctx."],[1721,"ctx."],[1732,"ctx."],[1751,"ctx."],[1791,"ctx."],[1803,"ctx."],[1824,"ctx."],[1869,"S."],[1892,"ctx."],[1901,"ctx."],[1949,"S."],[2002,"ctx."],[2069,"ctx."],[2071,"S."],[2113,"ctx."],[2149,"ctx."],[2225,"S."],[2300,"ctx."],[2318,"ctx."],[2371,"ctx."],[2403,"ctx."],[2405,"ctx."],[2521,"ctx."],[2591,"ctx."],[2621,"ctx."],[2737,"S."],[2765,"S."],[2795,"ctx."],[2856,"S."],[2882,"S."],[2902,"ctx."],[2935,"S."]]],
  ["localIntent","function localIntent(",704,"1c4b44f02c882a6cfe956f0e52c6f079c026cfe511dd5d3f35ba80db78b78edc",[]],
  ["reset","function reset(",582,"82db6e70317b121e8af2b54ce2016118bf0ab697cccafd2c21bb8966e1185d75",[[23,"S."],[39,"S."],[68,"ctx."],[86,"S."],[99,"S."],[109,"S."],[116,"S."],[122,"S."],[132,"S."],[142,"S."],[149,"S."],[158,"S."],[178,"S."],[193,"S."],[209,"S."],[225,"S."],[245,"S."],[255,"S."],[276,"S."],[297,"S."],[305,"S."],[320,"S."],[339,"S."],[359,"S."],[368,"S."],[383,"S."]]],
  ["notice","function notice(",198,"362301073531112d7547801dc8391cc08ad540f67147c7a2ce84eb8f2d8b4d9c",[[123,"S."],[135,"S."]]],
  ["show","function show(",242,"64c5c977465c1145304deba1297de1354636ed5876735fe7ac67c5639b516373",[[111,"ctx."],[128,"ctx."]]],
  ["problem","const problem =",99,"674b11d6dbaac3cb17aef143051432fcb31aa5d65c0519c037de3abef3f5dde3",[]],
  ["api","async function api(",718,"f8a217b7920b36d7a92d5129aaad822176d724f70306f4a7a813a48460fc2715",[[561,"ctx."]]],
  ["proof","const proof =",157,"e07da2bc361932db544101294235f7708c889fb8fe4317b060b8760ff9dbe6cc",[[57,"S."],[83,"S."],[97,"S."],[136,"S."]]],
  ["validateSession","async function validateSession(",159,"7caed1b30dc288c0b549e13f7f907b434685553fbdc512a7bc4430999ef0e364",[[55,"ctx."],[88,"S."],[95,"S."],[123,"ctx."]]],
  ["connect","async function connect(",531,"1c7b38a7052c57582f3522f4006c702afefc7452001f4bbc6edbfc15b0e7a323",[[47,"ctx."],[93,"ctx."],[179,"ctx."],[238,"ctx."],[297,"ctx."],[339,"ctx."],[376,"ctx."],[389,"S."],[417,"S."],[441,"S."],[465,"S."],[499,"S."],[518,"ctx."]]],
  ["initialize","async function initialize(",241,"89d385f48adc8fd23da81dee9991d2d6b72721e1dfe90a7006b4abf9ca2c4f3d",[[40,"ctx."],[68,"S."],[105,"ctx."],[135,"ctx."],[177,"ctx."],[207,"S."]]],
  ["personal","async function personal(",254,"2f5667afbc349a36eb1129bd91004ae8bf750969092d59280e4ded6743cd2b0a",[[54,"ctx."],[111,"ctx."],[163,"ctx."],[193,"ctx."],[213,"ctx."]]],
  ["failure","function failure(",2551,"cb35be4365428f76800a569eb85e03f2a0cea80f96cd4dddaa759aa14f597833",[[79,"ctx."],[266,"ctx."],[453,"ctx."],[652,"ctx."],[853,"ctx."],[961,"ctx."],[1082,"ctx."],[1238,"S."],[1270,"ctx."],[1427,"S."],[1447,"ctx."],[1669,"ctx."],[1795,"ctx."],[1929,"ctx."],[2118,"S."],[2149,"ctx."],[2298,"ctx."],[2402,"ctx."]]],
  ["deferRead","function deferRead(",636,"4b400d648123ee990a5e3ac441cca9fbf2906b32678eb5d4ea658664e04dec70",[[38,"S."],[50,"S."],[263,"S."],[331,"S."],[377,"S."],[392,"S."],[446,"S."],[469,"S."],[507,"S."],[571,"S."],[610,"epoch: S."],[617,"account: S."],[626,"tag: S."]]],
  ["sameSession","const sameSession =",124,"ab0e3acbaefa0a0551002555f627b5d1f4641f7f540f54cb2cf358b830a5de06",[[38,"S."],[66,"S."],[94,"S."],[120,"S."]]],
  ["todayIdentity","const todayIdentity =",73,"8367cf7e209a2b82fd3b6a302c0a778b4e53ac3447c71c559feb4b37966dbefc",[[31,"epoch: S."],[38,"account: S."],[47,"tag: S."],[58,"ctx."]]],
  ["addIntent","function addIntent(",369,"e22b37d4bc80823bd1cd119130761886cfdf1cc93bf7b58b22310376e78a9148",[[38,"S."],[50,"S."],[57,"S."],[138,"S."],[227,"ctx."],[283,"ctx."],[357,"conv: S."]]],
  ["checkIntent","function checkIntent(",366,"e9921d0b001503df5827707d1be2e049113068fc499a203c62c9a70b8aabf6ed",[[60,"S."],[90,"S."],[102,"S."],[109,"S."],[139,"S."],[151,"ctx."],[213,"ctx."]]],
  ["sameTodayWrite","function sameTodayWrite(",302,"87fc0008a31818a730756b574c286758d2e847a16d44739f7d7d6ace6c155c2d",[[89,"ctx."]]],
  ["deferTodayWrite","function deferTodayWrite(",266,"2b83a1774753aed52e5485976fcc576057bdfff1fe80a5887ebe2fd0de8c1f77",[[54,"ctx."],[69,"S."],[108,"S."],[136,"ctx."],[143,"ctx."]]],
  ["sameToday","const sameToday =",93,"326ce456d8c4cc9afc3f9a51e604ae7267d79db5f5ccce7a7be958a38f4717fc",[[30,"ctx."],[53,"ctx."],[85,"S."]]],
  ["addStillCurrent","const addStillCurrent =",276,"509edc0f12dcd06e6df113dd5765672e81dd1b7a1170843556eb644be0cc97ed",[[40,"ctx."],[61,"S."],[80,"S."],[104,"S."]]],
  ["newDayTexts","function newDayTexts(",560,"77757e667ae321c38389e09e4573ce9ba298a0afffca18494f779e18c5e8c3db",[]],
  ["matchingEntry","const matchingEntry =",204,"86712c6514ff6eb6f37998108eb2d664af7e29eb0de3bf769d233020097956da",[[34,"S."]]],
  ["checkStillCurrent","const checkStillCurrent =",137,"47eed3d95dcad1bc07e7466528d232991fb2925e97d98b16a229a5a6666104e3",[[42,"ctx."],[63,"S."],[83,"S."],[110,"ctx."]]],
  ["runDeferredToday","async function runDeferredToday(",1768,"817fb01defe5174cf0fb7ff1f5c1c9c75818805c124aec594a09404fca586b98",[[75,"S."],[99,"ctx."],[106,"ctx."],[368,"ctx."],[399,"ctx."],[448,"ctx."],[500,"ctx."],[551,"ctx."],[608,"ctx."],[639,"ctx."],[1089,"ctx."],[1096,"ctx."],[1164,"ctx."],[1233,"ctx."],[1273,"ctx."],[1314,"ctx."],[1355,"ctx."],[1388,"ctx."],[1574,"ctx."],[1594,"ctx."],[1613,"ctx."],[1646,"ctx."],[1684,"ctx."],[1692,"ctx."],[1737,"ctx."]]],
  ["run","async function run(",1607,"82b55324ead930ef9e2d9ed0b1019b3b6d78969f986d66e0d351ed7cbcfbb4d8",[[51,"S."],[72,"S."],[92,"S."],[385,"S."],[637,"S."],[690,"ctx."],[707,"ctx."],[788,"S."],[877,"ctx."],[975,"ctx."],[1058,"ctx."],[1165,"S."],[1274,"S."],[1292,"S."],[1322,"S."],[1343,"S."],[1359,"S."],[1404,"ctx."],[1458,"ctx."],[1468,"ctx."],[1533,"ctx."],[1543,"ctx."]]],
  ["brand","const brand =",76,"e70c5f2d3d41b956d44f1c4524342eb9b61fdbf388276d4c1e63770641048fd8",[[20,"ctx."],[22,"S."],[56,"ctx."]]],
  ["locale","const locale =",79,"9e48568ca8105578b23109a2faaf2a82a8a7738bf972943933aec4186caaef4d",[[21,"ctx."],[33,"ctx."],[53,"ctx."]]],
  ["appearance","const appearance =",94,"aae1239fea5591045b35fc8e0aed15f7db5f582a49e810759eafa2ce24597566",[[25,"ctx."],[37,"S."],[72,"ctx."]]],
  ["legal","const legal =",226,"b4a84efc6ded69ab131efdd798848919744e2168736fd18477551fd5177b1309",[[42,"ctx."],[83,"ctx."],[126,"ctx."],[193,"ctx."]]],
  ["pass","const pass =",233,"78a38ab671c7f98a2d81eabd38952054d4ce6b7e19ac13cf69bfeac54ac31387",[]],
  ["accountForm","function accountForm(",2527,"e0240bd8d703b55f60bf708d017fb71a9771632c0ddc520ce58a0d3cb84152ed",[[44,"S."],[78,"S."],[133,"ctx."],[200,"ctx."],[244,"ctx."],[338,"ctx."],[387,"ctx."],[481,"ctx."],[512,"ctx."],[523,"ctx."],[547,"ctx."],[566,"ctx."],[735,"ctx."],[823,"ctx."],[922,"ctx."],[1081,"ctx."],[1097,"ctx."],[1162,"ctx."],[1308,"ctx."],[1449,"ctx."],[1475,"ctx."],[1514,"ctx."],[1597,"ctx."],[1739,"ctx."],[1755,"ctx."],[1900,"ctx."],[2198,"ctx."],[2241,"ctx."],[2276,"ctx."],[2316,"ctx."],[2346,"ctx."],[2393,"ctx."],[2403,"ctx."],[2498,"ctx."]]],
  ["submitAccount","async function submitAccount(",1136,"6f01448d9abbd9e431a049fe73035753a8fdd173598918fd91bb601b563279fb",[[52,"S."],[159,"ctx."],[258,"ctx."],[615,"ctx."],[848,"ctx."],[860,"S."],[893,"S."],[966,"ctx."],[1018,"ctx."],[1031,"ctx."],[1051,"ctx."],[1078,"ctx."],[1085,"ctx."]]],
  ["tools","function tools(",961,"a387dfd3366a6c37781d32a438aa2fc25e2f2119285c4b6f5ef93095f083f121",[[62,"ctx."],[83,"ctx."],[176,"ctx."],[218,"ctx."],[344,"ctx."],[383,"ctx."],[515,"ctx."],[549,"ctx."],[629,"ctx."],[673,"ctx."],[828,"ctx."],[866,"ctx."]]],
  ["toolLabel","const toolLabel =",65,"5761be64ea63e1a33c1830148d159e4b6472ff72b1f1d3cffb6c7ece1daa4afb",[[25,"ctx."],[30,"ctx."],[51,"ctx."]]],
  ["quick","const quick =",198,"5cb0de8ef229371ed7c780555fb6f91aedb3a2b9c31663f60c48d420c124947e",[[108,"ctx."],[113,"ctx."],[140,"S."]]],
  ["composer","function composer(",1026,"eb6cf7178ddac7798994decbadc0c6a262aa320a5292fcbe2a371d328ff83bcd",[[40,"S."],[158,"ctx."],[203,"ctx."],[211,"S."],[257,"S."],[315,"S."],[366,"ctx."],[368,"S."],[421,"ctx."],[532,"ctx."],[534,"S."],[582,"ctx."],[601,"ctx."],[649,"ctx."],[660,"ctx."],[670,"S."],[678,"ctx."],[716,"S."],[781,"ctx."],[822,"ctx."],[885,"ctx."],[936,"S."],[952,"S."],[981,"ctx."]]],
  ["receipt","function receipt(",444,"a98a0bd97536115977563a7ae50973095b3ac795b1d1da3efb57844bdfc77ab2",[[74,"ctx."],[151,"ctx."],[350,"ctx."]]],
  ["evidence","function evidence(",1110,"0c9ae0bc56b5ba1808f0f362b6e79959fcf03074a5f981a507ddf3c842f6ee10",[[97,"ctx."],[300,"ctx."],[315,"ctx."],[342,"ctx."],[442,"ctx."],[580,"ctx."],[663,"ctx."],[686,"ctx."],[711,"ctx."],[732,"ctx."],[833,"ctx."],[864,"ctx."],[945,"ctx."],[988,"ctx."]]],
  ["openSource","async function openSource(",774,"d2824d091957d107eb0e8ac54fbaa765c7e1f718aaa56b6ad6ec5393982f82a2",[[57,"ctx."],[355,"ctx."],[371,"ctx."],[639,"ctx."]]],
  ["result","function result(",2059,"1f045a67ec7790b4d7ca833f609abf76e5d3b8d7286979c7578484b10d4f5036",[[85,"ctx."],[154,"ctx."],[215,"ctx."],[344,"ctx."],[392,"ctx."],[492,"ctx."],[684,"ctx."],[799,"ctx."],[953,"ctx."],[1235,"ctx."],[1269,"ctx."],[1351,"ctx."],[1371,"ctx."],[1406,"ctx."],[1430,"ctx."],[1504,"ctx."],[1518,"ctx."],[1529,"ctx."],[1549,"ctx."],[1592,"ctx."],[1616,"ctx."],[1673,"ctx."],[1696,"ctx."],[1728,"ctx."],[1766,"ctx."],[1826,"ctx."],[1846,"ctx."],[1873,"ctx."],[1904,"ctx."],[1923,"ctx."],[1967,"ctx."],[1995,"ctx."]]],
  ["chat","function chat(",1377,"f8537bd8b1c2ac0c0eb4751eb3757b9a00b0ddaf3ae535d6afb92cd040eb2858",[[41,"S."],[66,"ctx."],[231,"S."],[259,"ctx."],[427,"ctx."],[561,"ctx."],[606,"S."],[622,"S."],[732,"ctx."],[787,"ctx."],[800,"ctx."],[887,"S."],[920,"ctx."],[999,"S."],[1008,"ctx."],[1029,"S."],[1066,"ctx."],[1206,"ctx."],[1218,"ctx."],[1341,"ctx."]]],
  ["resetChat","function resetChat(",162,"b44f65cee7fb2343553b7b17268fd08c64c58495d54b45787eab1cfa0b52a265",[[27,"S."],[47,"S."],[55,"S."],[70,"S."],[89,"S."],[106,"S."],[121,"S."],[140,"S."]]],
  ["finishTurn","function finishTurn(",223,"24e52bcfa546344fefdc4c74c26362111ae59ebab780f6c67bf5a81a2eaf9518",[[39,"S."],[71,"S."],[120,"S."],[127,"S."],[148,"S."],[168,"S."],[176,"S."],[191,"S."],[210,"ctx."]]],
  ["submitChat","async function submitChat(",1872,"12257547222a06e2dd8b91765145a28a9b315034d416ba48eb90444a9ab75116",[[48,"S."],[80,"S."],[116,"S."],[134,"ctx."],[169,"S."],[225,"S."],[345,"ctx."],[352,"ctx."],[462,"ctx."],[514,"S."],[525,"S."],[591,"S."],[599,"S."],[618,"ctx."],[672,"S."],[746,"ctx."],[820,"S."],[903,"S."],[929,"lang: S."],[973,"ctx."],[995,"S."],[1027,"S."],[1061,"S."],[1068,"S."],[1091,"S."],[1099,"S."],[1116,"ctx."],[1156,"ctx."],[1187,"S."],[1240,"ctx."],[1263,"S."],[1294,"S."],[1313,"ctx."],[1358,"ctx."],[1419,"ctx."],[1441,"ctx."],[1570,"ctx."],[1596,"ctx."],[1695,"S."],[1792,"S."],[1812,"ctx."]]],
  ["lookup","async function lookup(",633,"2e8cc6a016fce1cbb02d1fdfa4581172409b83efa521983ff43c8cf10309ca56",[[40,"S."],[79,"ctx."],[121,"ctx."],[301,"ctx."],[326,"ctx."],[462,"ctx."],[504,"ctx."],[520,"ctx."]]],
  ["historyPage","async function historyPage(",340,"d43b4ea150d95eb3927d331724726798bdc1fd487bceb0a01acbc8e482d99c37",[[54,"S."],[87,"ctx."],[177,"S."],[275,"S."],[305,"S."],[327,"ctx."]]],
  ["openChat","async function openChat(",248,"1914937a1e580d9ce2c8c634d5845605802296bafc322b4095d4e41245c284a1",[[53,"ctx."],[105,"ctx."],[122,"S."],[137,"S."],[169,"S."],[235,"ctx."]]],
  ["localDate","function localDate(",205,"3e9b333ceb1b48bce964b050195781900c6e29edb8481f33202c75d1ad3809fa",[]],
  ["refreshLists","async function refreshLists(",309,"c71c0dd2367c83b7ad67efac01995a7e2a438fa5637083f61dff63fe9cacab5c",[[49,"ctx."],[85,"ctx."],[122,"S."],[142,"S."],[172,"S."]]],
  ["setDone","async function setDone(",1801,"01910ba0b9db644b95f9889077e61c5a2479f02a4cc970426414954d93ef89ca",[[74,"S."],[133,"S."],[145,"ctx."],[172,"ctx."],[194,"ctx."],[210,"ctx."],[226,"ctx."],[399,"ctx."],[614,"S."],[843,"S."],[976,"ctx."],[1141,"ctx."],[1187,"ctx."],[1215,"ctx."],[1233,"ctx."],[1461,"ctx."],[1563,"ctx."],[1581,"ctx."]]],
  ["progressText","const progressText =",121,"9d9204efb88c0083a5b3e575aa484c18f0ec8741d15f0da155fc10dcbc683cca",[[32,"ctx."],[58,"S."],[89,"S."]]],
  ["todayPage","async function todayPage(",589,"88a18c5f2829d01159b1e81d54c7a4d6dac56b27251d68f5b2dd67aeb0418d07",[[48,"ctx."],[117,"ctx."],[217,"S."],[337,"ctx."],[366,"ctx."],[386,"S."],[411,"ctx."],[419,"ctx."],[459,"S."],[490,"S."],[525,"S."],[556,"S."],[576,"ctx."]]],
  ["taskLabel","function taskLabel(",1567,"e9900143577591942773be05fef3ef30803f668d790a901a00f6ca8248d1b0ef",[[1487,"ctx."],[1528,"ctx."]]],
  ["today","function today(",1918,"c56b0c6b5bfe07947733a278da59113bb7c35865dd1323941142067ff4b2a206",[[36,"S."],[93,"ctx."],[327,"ctx."],[354,"ctx."],[387,"ctx."],[468,"S."],[597,"ctx."],[627,"ctx."],[629,"S."],[701,"S."],[776,"S."],[794,"ctx."],[909,"S."],[1046,"ctx."],[1114,"ctx."],[1124,"ctx."],[1143,"ctx."],[1223,"ctx."],[1264,"ctx."],[1291,"ctx."],[1338,"S."],[1353,"S."],[1410,"ctx."],[1448,"ctx."],[1467,"ctx."],[1527,"ctx."],[1566,"ctx."],[1637,"ctx."],[1639,"S."],[1654,"ctx."],[1747,"S."],[1756,"ctx."],[1766,"ctx."],[1809,"S."],[1823,"S."],[1832,"S."],[1849,"ctx."],[1859,"ctx."]]],
  ["history","function history(",813,"cdf92f372f83b7782712826b426b1096b57853e966adefa5d749bc16b9b0dfac",[[62,"ctx."],[121,"ctx."],[283,"S."],[298,"S."],[345,"ctx."],[357,"ctx."],[369,"ctx."],[393,"ctx."],[429,"ctx."],[449,"ctx."],[488,"ctx."],[490,"ctx."],[581,"ctx."],[675,"S."],[684,"ctx."],[694,"ctx."],[746,"ctx."],[759,"ctx."]]],
  ["prefs","function prefs(",743,"b7b456c237c45c2a8c0188d8fff4bf05e4f13ec1a1324445cf033853168cf1ba",[[62,"ctx."],[173,"ctx."],[175,"S."],[196,"ctx."],[201,"S."],[219,"ctx."],[231,"ctx."],[252,"ctx."],[296,"ctx."],[310,"ctx."],[329,"ctx."],[407,"ctx."],[444,"ctx."],[455,"ctx."],[460,"S."],[497,"ctx."],[542,"ctx."],[554,"ctx."],[574,"ctx."],[634,"ctx."],[672,"ctx."],[707,"ctx."]]],
  ["helpLinks","const helpLinks =",192,"5e218e43f8e5cb7bf9a14a91d4666d47c8284e75823ad848d2f4ef3bfdb710e8",[[28,"ctx."],[41,"ctx."],[69,"ctx."],[118,"ctx."],[128,"ctx."],[149,"ctx."]]],
  ["shell","function shell(",1688,"d167abacda6473ff6b7d103a321478e99687f72426bad10872ea107f292e39c0",[[70,"ctx."],[130,"ctx."],[188,"ctx."],[247,"ctx."],[308,"ctx."],[434,"ctx."],[464,"ctx."],[522,"S."],[566,"S."],[707,"ctx."],[717,"ctx."],[740,"ctx."],[837,"ctx."],[937,"ctx."],[942,"ctx."],[1006,"ctx."],[1020,"ctx."],[1059,"ctx."],[1061,"S."],[1087,"ctx."],[1092,"S."],[1103,"ctx."],[1225,"ctx."],[1244,"ctx."],[1278,"ctx."],[1289,"ctx."],[1301,"ctx."],[1367,"ctx."],[1378,"ctx."],[1393,"ctx."],[1416,"ctx."],[1522,"S."],[1566,"ctx."],[1575,"ctx."],[1582,"ctx."],[1602,"ctx."],[1609,"ctx."],[1616,"S."]]],
  ["render","function render(",392,"d7c74fd98620c882c514814e7cce177b5af88e2794bcf95c1c382e5d78503ef5",[[49,"S."],[83,"ctx."],[138,"S."],[166,"S."],[177,"S."],[199,"ctx."],[209,"ctx."],[232,"S."],[257,"S."],[266,"ctx."]]],
  ["showInfo","function showInfo(",4643,"08f8ff043642b8c6d55988e3fb8692d3b9cf04e72f5f854395db7de898f7907f",[[70,"ctx."],[115,"ctx."],[407,"ctx."],[696,"ctx."],[730,"ctx."],[1120,"ctx."],[1706,"ctx."],[1752,"ctx."],[2088,"ctx."],[2521,"ctx."],[2564,"ctx."],[3208,"ctx."],[3567,"ctx."],[3612,"ctx."],[3870,"ctx."],[4231,"ctx."],[4339,"S."],[4364,"ctx."],[4381,"ctx."],[4511,"ctx."]]],
  ["saveToday","async function saveToday(",705,"6e4df9fbb12ec342618d34b4f14637a87a4d2eddcf16b9db07ca2e0aaa5c93cd",[[37,"ctx."],[214,"ctx."],[221,"ctx."],[411,"ctx."],[504,"ctx."],[543,"ctx."],[611,"ctx."],[692,"ctx."]]],
  ["act","async function act(",5750,"f57e05aa3e3d71d7c70fc01781645fb7d623e0557793c6636b19cbec2d13d810",[[177,"S."],[300,"S."],[386,"S."],[691,"ctx."],[784,"S."],[892,"ctx."],[930,"ctx."],[990,"S."],[1017,"S."],[1038,"ctx."],[1285,"S."],[1338,"S."],[1362,"ctx."],[1418,"S."],[1426,"S."],[1508,"S."],[1515,"ctx."],[1579,"ctx."],[1595,"ctx."],[1666,"ctx."],[1675,"ctx."],[1695,"ctx."],[1748,"ctx."],[1759,"ctx."],[1782,"ctx."],[1825,"ctx."],[1840,"ctx."],[1863,"ctx."],[1918,"ctx."],[1931,"ctx."],[1956,"ctx."],[2001,"ctx."],[2014,"ctx."],[2033,"ctx."],[2099,"ctx."],[2180,"ctx."],[2196,"ctx."],[2296,"ctx."],[2331,"ctx."],[2346,"ctx."],[2362,"S."],[2375,"ctx."],[2506,"ctx."],[2558,"ctx."],[2670,"ctx."],[2696,"ctx."],[2847,"ctx."],[3029,"S."],[3054,"ctx."],[3092,"ctx."],[3157,"ctx."],[3171,"ctx."],[3253,"ctx."],[3262,"S."],[3377,"S."],[3385,"S."],[3408,"S."],[3434,"S."],[3458,"S."],[3527,"ctx."],[3579,"ctx."],[3595,"ctx."],[3658,"ctx."],[3663,"S."],[3716,"ctx."],[3961,"ctx."],[3981,"ctx."],[4026,"ctx."],[4037,"ctx."],[4147,"ctx."],[4177,"ctx."],[4211,"ctx."],[4265,"ctx."],[4314,"ctx."],[4380,"ctx."],[4432,"ctx."],[4482,"ctx."],[4507,"S."],[4550,"ctx."],[4575,"S."],[4623,"ctx."],[4660,"S."],[4711,"ctx."],[4813,"S."],[4838,"S."],[4865,"S."],[4901,"ctx."],[5039,"ctx."],[5046,"ctx."],[5135,"ctx."],[5231,"ctx."],[5458,"S."],[5490,"S."],[5523,"S."],[5605,"ctx."],[5638,"ctx."],[5672,"ctx."],[5737,"ctx."]]],
  ["$events","D.addEventListener('click'",4501,"25abcc17e7f0548968c4116f313dcdacf8d7447c261951cc3a1374b9ad98a4a0",[[191,"ctx."],[220,"S."],[250,"ctx."],[287,"ctx."],[324,"ctx."],[334,"ctx."],[470,"ctx."],[480,"ctx."],[533,"ctx."],[537,"ctx."],[592,"ctx."],[596,"ctx."],[704,"S."],[739,"ctx."],[853,"S."],[899,"S."],[944,"S."],[1003,"S."],[1094,"S."],[1126,"S."],[1210,"S."],[1262,"S."],[1274,"S."],[1292,"S."],[1453,"S."],[1641,"ctx."],[1683,"S."],[1869,"S."],[1960,"ctx."],[2009,"ctx."],[2016,"ctx."],[2024,"ctx."],[2071,"ctx."],[2081,"ctx."],[2483,"ctx."],[2600,"S."],[2689,"ctx."],[2873,"ctx."],[2951,"S."],[3027,"ctx."],[3064,"S."],[3103,"ctx."],[3203,"S."],[3238,"ctx."],[3354,"S."],[3376,"S."],[3402,"ctx."],[3550,"S."],[3641,"S."],[3665,"S."],[3831,"ctx."],[4126,"S."],[4153,"S."],[4168,"ctx."],[4226,"S."],[4243,"ctx."],[4260,"ctx."],[4357,"ctx."],[4397,"ctx."],[4432,"ctx."],[4470,"ctx."],[4477,"ctx."]]]
];

function positions(source, anchor) {
  const needle = '\n  ' + anchor;
  const found = [];
  for (let at = source.indexOf(needle); at !== -1; at = source.indexOf(needle, at + needle.length)) {
    found.push(at + 3);
  }
  return found;
}

function normalizeSection(source, start, length, slots, usingState) {
  let observed = start, original = 0, normalized = '';
  for (const [position, insertion] of slots) {
    normalized += source.slice(observed, observed + position - original);
    observed += position - original;
    original = position;
    if (insertion === 'ctx.') {
      if (usingState && source.startsWith(insertion, observed)) observed += insertion.length;
    } else if (usingState) {
      assert.ok(source.startsWith(insertion, observed), 'state reference must use ' + insertion);
      observed += insertion.length;
    }
  }
  normalized += source.slice(observed, observed + length - original);
  observed += length - original;
  assert.ok(observed === source.length || source[observed] === '\n',
    'original declaration must end at the original boundary');
  return normalized;
}

function assertState(files) {
  const ui = files.get('ui.js');
  const starts = positions(ui, 'const S = {');
  assert.ok(starts.length <= 1, 'one state object');
  const usingState = starts.length === 1;
  if (usingState) {
    const end = ui.indexOf('\n  };', starts[0]);
    assert.ok(end >= 0, 'state object must have a closing delimiter');
    const fields = ui.slice(starts[0] + 'const S = {'.length, end)
      .trim().split(/,\n/).map(line => line.trim().replace(/,$/, ''))
      .map(line => {
        const colon = line.indexOf(':');
        assert.ok(colon > 0, 'expected an explicit state initializer');
        return [line.slice(0, colon), line.slice(colon + 1).trim()];
      });
    assert.deepEqual(fields, state, '33 original state names and initializers');
    for (const {anchor} of legacyState) assert.equal(positions(ui, anchor).length, 0);
  } else {
    assert.equal(files.size, 1, 'extract state before moving functions');
    for (const {anchor, length, sha256} of legacyState) {
      const found = positions(ui, anchor);
      assert.equal(found.length, 1, 'one declaration: ' + anchor);
      assert.equal(digest(ui.slice(found[0], found[0] + length)), sha256, anchor);
    }
  }
  for (const [name, source] of files) {
    if (name !== 'ui.js') {
      assert.equal(positions(source, 'const S = {').length, 0, 'state belongs only to ui.js');
      for (const {anchor} of legacyState) assert.equal(positions(source, anchor).length, 0);
    }
  }
  return usingState;
}

function checkSections(files) {
  const usingState = assertState(files);
  const expected = new Set(sections.map(([name]) => name));
  for (const [filename, source] of files) {
    for (const match of source.matchAll(/^  (?:(?:async )?function ([\w$]+)\(|const ([\w$]+) =)/gm)) {
      const name = match[1] || match[2];
      assert.ok(expected.has(name) || (filename === 'ui.js' && ['D', 'base', 'S', 'ctx'].includes(name)),
        'unexpected top-level declaration: ' + filename + ':' + name);
    }
  }
  for (const [name, anchor, length, sha256, slots] of sections) {
    const found = [...files].flatMap(([filename, source]) =>
      positions(source, anchor).map(start => ({filename, source, start})));
    assert.equal(found.length, 1, 'exactly one original declaration: ' + name);
    const {source, start} = found[0];
    const normalized = normalizeSection(source, start, length, slots, usingState);
    assert.equal(digest(normalized), sha256, 'source changed: ' + name);
  }
}

function readSources() {
  const names = fs.readdirSync(directory).filter(name => /^ui(?:\.[a-z]+)?\.js$/.test(name));
  return new Map(names.map(name => [name, fs.readFileSync(path.join(directory, name), 'utf8')]));
}

test('personal UI split preserves the original declarations and shared state', () => {
  checkSections(readSources());
});
