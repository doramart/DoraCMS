'use strict';

const assert = require('assert');
const ContentService = require('../../app/service/content');
const UnifiedCache = require('../../app/utils/unifiedCache');

describe('Content list comment counts', () => {
  it('keeps the page and counts on Redis cache hits even with a legacy cached value', async () => {
    const stored = new Map();
    const cache = new UnifiedCache({
      config: { cache: { type: 'redis', watch: { enabled: false } } },
      redis: {
        get: async key => stored.get(key) || null,
        setex: async (key, ttl, value) => stored.set(key, value),
      },
      logger: { info() {} },
    });
    await cache.set('comment_counts:42,article-id', {});

    let countQueries = 0;
    const service = Object.create(ContentService.prototype);
    service.ctx = {
      app: { cache },
      logger: { error: (message, error) => assert.fail(`${message} ${error}`) },
      service: {
        message: {
          async count({ contentId }) {
            countQueries++;
            return contentId.$eq === 42 ? 3 : 0;
          },
        },
        contentInteraction: {
          async getInteractionCounts() {
            return { praiseCounts: new Map(), favoriteCounts: new Map(), despiseCounts: new Map() };
          },
        },
      },
    };
    const articles = [{ id: 42 }, { id: 'article-id' }];
    for (let i = 0; i < 2; i++) {
      const result = await service.renderContentListOptimized(undefined, articles);
      assert.deepStrictEqual(
        result.map(row => [row.id, row.commentNum]),
        [
          [42, 3],
          ['article-id', 0],
        ]
      );
    }
    assert.strictEqual(countQueries, articles.length);
  });
});
