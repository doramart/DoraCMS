/**
 * Created by Administrator on 2015/5/30.
 */

'use strict';
const _ = require('lodash');
const fs = require('fs');
const path = require('path');
const shell = require('shelljs');
const { promisify } = require('util');
const { pipeline } = require('stream');
const axios = require('axios');
const { randomBytes } = require('crypto');
const unzip = require('node-unzip-2');
const url = require('url');
const { publicAxiosOptions } = require('./outboundRequest');

const pipe = promisify(pipeline);

const templateConfig = {
  // 扫描某路径下文件夹是否存在
  checkExistFile(targetPath, forderArr) {
    let distPath = true;
    for (let i = 0; i < forderArr.length; i++) {
      const forder = forderArr[i];
      if (!fs.existsSync(`${targetPath}/${forder}`)) {
        distPath = false;
        break;
      }
    }
    return distPath;
  },

  _checkDistForder(ctx, targetPath, forderArr) {
    return new Promise(resolve => {
      const checkState = this.checkExistFile(targetPath, forderArr);
      if (checkState) {
        resolve();
      } else {
        const checkTimer = setInterval(() => {
          if (this.checkExistFile(targetPath, forderArr)) {
            clearInterval(checkTimer);
            resolve();
          }
        }, 2000);
      }
    });
  },

  async downloadTempFile(fileUrl, downloadDir) {
    const options = publicAxiosOptions(fileUrl);
    const filename = (url.parse(fileUrl).pathname || '').split('/').pop();
    if (!filename || filename === '.' || filename === '..' || fileUrl.includes('\\')) {
      throw new Error('Invalid template download filename');
    }

    await fs.promises.mkdir(downloadDir, { recursive: true });
    const response = await axios.get(fileUrl, {
      ...options,
      responseType: 'stream',
      timeout: 30000,
      validateStatus: () => true,
    });
    const stream = response.data;
    if (response.status !== 200) {
      stream.destroy();
      throw new Error(`Template download returned HTTP ${response.status}`);
    }

    const partialPath = path.join(downloadDir, `.download-${randomBytes(16).toString('hex')}`);
    try {
      await pipe(stream, fs.createWriteStream(partialPath, { flags: 'wx' }));
      await fs.promises.rename(partialPath, path.join(downloadDir, filename));
    } finally {
      await fs.promises.rm(partialPath, { force: true });
    }
  },

  extractfile(ctx, app, DOWNLOAD_DIR, target_path, tempObj, installType) {
    return new Promise((resolve, reject) => {
      // 下载完成后解压缩
      const extract = unzip.Extract({
        path: DOWNLOAD_DIR,
      });
      extract.on('error', function (err) {
        console.log(err);
        // 解压异常处理
        reject(err);
      });
      extract.on('finish', async () => {
        console.log('解压完成!!');
        // 解压完成处理入库操作
        if (installType === 'create') {
          const newTempObj = _.assign({}, tempObj, {
            using: false,
            items: [],
            shopTempId: tempObj.id,
            version: tempObj.version.join(),
          });
          delete newTempObj.id;
          // TODO: 需要修改
          await ctx.service.contentTemplate.create(newTempObj);
        } else if (installType === 'update') {
          if (ctx.query.localTempId) {
            delete tempObj.id;
            await ctx.service.contentTemplate.update(ctx.query.localTempId, tempObj);
          }
        }

        await this._checkDistForder(ctx, app.config.temp_view_forder + tempObj.alias + '/dist', [
          'images',
          'css',
          'js',
        ]);
        setTimeout(() => {
          resolve(tempObj.alias);
        }, 5000);
      });
      fs.createReadStream(target_path).pipe(extract);
    });
  },

  async copyThemeToStaticForder(ctx, app, tempAlias, DOWNLOAD_DIR) {
    const temp_static_forder = app.config.temp_static_forder;
    const fromPath = app.config.temp_view_forder + tempAlias + '/dist/*';
    const assetsPath = app.config.temp_view_forder + tempAlias + '/assets';
    const targetPath = temp_static_forder + tempAlias;
    const targetAssetPath = path.join(app.config.baseDir, 'app/assets');
    // 拷贝静态资源
    if (!fs.existsSync(targetPath)) {
      shell.mkdir('-p', targetPath);
    }
    shell.mv('-n', fromPath, targetPath);
    if (!fs.existsSync(targetAssetPath)) {
      shell.mkdir('-p', targetAssetPath);
    }
    shell.mv('-f', assetsPath, targetAssetPath + `/${tempAlias}`);
    // 拷贝静态资源源文件
    // ctx.helper.copyForder(fromPath, targetPath);
    // ctx.helper.copyForder(assetsPath, targetAssetPath);
    await ctx.helper.deleteFolder(DOWNLOAD_DIR + `${tempAlias}.zip`);
    const macFile = DOWNLOAD_DIR + '__MACOSX';
    if (fs.existsSync(macFile)) {
      await ctx.helper.deleteFolder(macFile);
    }
  },

  async deleteThemeStaticForder(app, tempAlias) {
    const temp_static_forder = app.config.temp_static_forder;
    const tempPath = app.config.temp_view_forder + tempAlias;
    const tempStaticPath = temp_static_forder + tempAlias;
    const tempAssetsPath = path.join(app.config.baseDir, `app/assets/${tempAlias}`);

    shell.rm('-rf', tempPath);
    shell.rm('-rf', tempStaticPath);
    shell.rm('-rf', tempAssetsPath);
  },

  // OPTION_DATABASE_END
};
module.exports = templateConfig;
