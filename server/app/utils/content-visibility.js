'use strict';

const { CONTENT } = require('../constants/SystemConstants');

function isPublicContent(content) {
  return content?.state === CONTENT.STATUS.PUBLISHED && content.draft === '0';
}

module.exports = { isPublicContent };
