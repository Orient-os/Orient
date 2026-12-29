'use strict';
const fs = require('node:fs');
const path = require('node:path');

module.exports = function copyAnswerApp(source, project) {
  // Copy only runtime inputs. Other tests can remove workspaces during traversal.
  fs.mkdirSync(project);
  for (const name of ['app.js', 'server.js', 'package.json', 'src', 'website']) {
    fs.cpSync(path.join(source, name), path.join(project, name), { recursive: true });
  }
  const dependencies = path.join(source, 'node_modules');
  if (fs.existsSync(dependencies)) {
    fs.symlinkSync(dependencies, path.join(project, 'node_modules'), 'junction');
  }
};
