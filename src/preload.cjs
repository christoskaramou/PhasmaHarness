const { contextBridge, ipcRenderer } = require('electron');
const api = {};
api.copyText = text => ipcRenderer.invoke('copyText', text);
api.nativeProviderAction = (id, action) => ipcRenderer.invoke('nativeProviderAction', id, action);
api.runnerOnExit = value => ipcRenderer.invoke('runnerOnExit', value);
api.runnerInfo = () => ipcRenderer.invoke('runnerInfo');
api.runnerAutostart = enabled => ipcRenderer.invoke('runnerAutostart', enabled);
api.runnerNotifications = enabled => ipcRenderer.invoke('runnerNotifications', enabled);
api.quitRunner = () => ipcRenderer.invoke('quitRunner');
api.restartRunner = () => ipcRenderer.invoke('restartRunner');
api.setAppearance = mode => ipcRenderer.invoke('setAppearance', mode);
api.onAppearance = callback => {
  const listener = (_event, mode) => callback(mode);
  ipcRenderer.on('appearance', listener);
  return () => ipcRenderer.removeListener('appearance', listener);
};
for (const method of ['remoteInfo', 'remoteStart', 'remoteStop', 'remoteDisconnectAll', 'remoteResetLink'])
  api[method] = (...args) => ipcRenderer.invoke(method, ...args);
api.exportConversation = id => ipcRenderer.invoke('exportConversation', id);
api.saveAgent = value => ipcRenderer.invoke('saveAgent', value);
api.renameHub = name => ipcRenderer.invoke('renameHub', name);
api.saveGroup = value => ipcRenderer.invoke('saveGroup', value);
api.voiceInfo = () => ipcRenderer.invoke('voiceInfo');
api.readDocument = value => ipcRenderer.invoke('readDocument', value);
api.voiceStart = value => ipcRenderer.invoke('voiceStart', value);
api.voiceStop = id => ipcRenderer.invoke('voiceStop', id);
api.voiceTranscribe = (id, audio, options) => ipcRenderer.invoke('voiceTranscribe', id, audio, options);
api.voicePlan = value => ipcRenderer.invoke('voicePlan', value);
api.voiceLiveStatus = () => ipcRenderer.invoke('voiceLiveStatus');
api.voiceLiveStart = value => ipcRenderer.invoke('voiceLiveStart', value);
api.voiceLiveAudio = (id, audio) => ipcRenderer.invoke('voiceLiveAudio', id, audio);
api.voiceLiveStop = id => ipcRenderer.invoke('voiceLiveStop', id);
api.voiceKey = (provider, key) => ipcRenderer.invoke('voiceKey', provider, key);
api.speechInfo = () => ipcRenderer.invoke('speechInfo');
api.speechPrepare = () => ipcRenderer.invoke('speechPrepare');
api.speechSay = value => ipcRenderer.invoke('speechSay', value);
api.onVoice = callback => {
  const listener = (_event, value) => callback(value);
  ipcRenderer.on('voice', listener);
  return () => ipcRenderer.removeListener('voice', listener);
};
api.deleteAgent = id => ipcRenderer.invoke('deleteAgent', id);
api.clearConversation = (agentId, groupId) => ipcRenderer.invoke('clearConversation', agentId, groupId);
api.answerConfirmation = (id, accepted) => ipcRenderer.invoke('answerConfirmation', id, accepted);
api.openActivityLog = agentId => ipcRenderer.invoke('openActivityLog', agentId);
api.onConfirmation = callback => {
  const listener = (_event, options) => callback(options);
  ipcRenderer.on('confirmation', listener);
  return () => ipcRenderer.removeListener('confirmation', listener);
};
// A question the main process withdrew (it expired, or its work stopped): its dialog closes unanswered.
api.onConfirmationClosed = callback => {
  const listener = (_event, id) => callback(id);
  ipcRenderer.on('confirmationClosed', listener);
  return () => ipcRenderer.removeListener('confirmationClosed', listener);
};
api.queuedMessage = (...args) => ipcRenderer.invoke('queuedMessage', ...args);
api.backgroundTask = (...args) => ipcRenderer.invoke('backgroundTask', ...args);
api.replySuggestion = id => ipcRenderer.invoke('replySuggestion', id);
api.suggestNext = id => ipcRenderer.invoke('suggestNext', id);
api.suggestWiki = id => ipcRenderer.invoke('suggestWiki', id);
api.summarizeLast = id => ipcRenderer.invoke('summarizeLast', id);
api.adviseChat = (id, question) => ipcRenderer.invoke('adviseChat', id, question);
api.setGoal = (id, text) => ipcRenderer.invoke('setGoal', id, text);
api.editTasks = (id, change) => ipcRenderer.invoke('editTasks', id, change);
api.requestReview = (id, focus) => ipcRenderer.invoke('requestReview', id, focus);
api.visualize = (id, prompt = '', options = {}) => ipcRenderer.invoke('visualize', id, prompt, options);
api.connectorList = () => ipcRenderer.invoke('connectorList');
api.routineList = agentId => ipcRenderer.invoke('routineList', agentId);
api.connectorSave = input => ipcRenderer.invoke('connectorSave', input);
api.connectorAction = (id, action) => ipcRenderer.invoke('connectorAction', id, action);
api.phasmaGameChecks = workspace => ipcRenderer.invoke('phasmaGameChecks', workspace);
api.reviseJob = args => ipcRenderer.invoke('reviseJob', args);
api.reconcileJob = args => ipcRenderer.invoke('reconcileJob', args);
api.artifactAction = args => ipcRenderer.invoke('artifactAction', args);
api.jobBudget = args => ipcRenderer.invoke('jobBudget', args);
api.stopArtifactRun = id => ipcRenderer.invoke('stopArtifactRun', id);
api.stopDownloads = () => ipcRenderer.invoke('stopDownloads');
api.browseWorkspace = (...args) => ipcRenderer.invoke('browseWorkspace', ...args);
for (const method of ['cursorLogin', 'cursorRefresh', 'cursorLogout', 'claudeLogin', 'claudeRefresh', 'claudeLogout', 'connectChatGPT', 'logoutChatGPT', 'installProvider', 'providerSettings', 'providerKey', 'providerModels', 'providerUsage', 'localModel', 'renewModels', 'bootstrap', 'settings', 'jevSaveKey', 'jevRemoveKey', 'jevTest', 'create', 'permissions', 'load', 'image', 'stepDetail', 'rename', 'archive', 'deleteSession', 'preview', 'send', 'compact', 'stop', 'answer', 'checks', 'acknowledgeTask', 'applyCopy', 'undoComparison', 'undoRule', 'dreamNow', 'dismissSkillNotice', 'previewUndo', 'undoTurn', 'trustWorkspace', 'proposeWiki', 'chooseWorkspace', 'openLink', 'openFile', 'linkImage', 'diagnostics', 'openLogs', 'appInfo', 'checkUpdates']) {
  api[method] = (...args) => ipcRenderer.invoke(method, ...args);
}
api.updateStatus = () => ipcRenderer.invoke('updateStatus');
api.installUpdate = () => ipcRenderer.invoke('installUpdate');
api.onUpdate = callback => {
  const listener = (_event, state) => callback(state);
  ipcRenderer.on('update', listener);
  return () => ipcRenderer.removeListener('update', listener);
};
api.onTray = callback => {
  const listener = (_event, request) => callback(request);
  ipcRenderer.on('tray', listener);
  return () => ipcRenderer.removeListener('tray', listener);
};
api.onState = callback => {
  const listener = (_event, state) => callback(state);
  ipcRenderer.on('state', listener);
  return () => ipcRenderer.removeListener('state', listener);
};
contextBridge.exposeInMainWorld('router', api);
