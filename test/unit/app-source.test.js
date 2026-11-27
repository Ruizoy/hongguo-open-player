'use strict';

// Channel order in fetchAppPlayUrl (v1.0, changed from v1.13.4): the
// vendored jk engine's SDK channel (src/server/native/jk/) leads every
// resolve; the persistent-device App ladder and openhongguo survive
// only as one last-resort fallback stage after the SDK channel failed.
// These tests stub all three seams (module.exports.requestJson /
// openhongguoResolve / jkFetchAppPlayUrl) and pin that order, the jk
// result mapping onto the historical shape, and the codec policy
// applied to jk results.

const test = require('node:test');
const assert = require('node:assert/strict');

const appSource = require('../../src/server/native/app-source');

function ladderEntry(vid, mutateModel) {
    const model = {
        video_list: [{
            definition: '1080p', quality: '1080p', vtype: 'mp4', codec_type: 'h264',
            main_url: `https://qznovelvod.com/video_${vid}.mp4`, size: 1000,
            vwidth: 1080, vheight: 1920, encrypt_info: { encrypt: false },
        }],
    };
    if (mutateModel) mutateModel(model);
    return { video_model: JSON.stringify(model) };
}

function ladderSuccess(vid) {
    return async url => {
        if (url.includes('register')) return { code: 0, device_id_str: '999', install_id_str: '888' };
        return { code: 0, data: { [vid]: ladderEntry(vid) } };
    };
}

function ladderEmpty() {
    return async url => {
        if (url.includes('register')) return { code: 0, device_id_str: '999', install_id_str: '888' };
        throw Object.assign(new Error('App upstream returned empty response'), { code: 'EMPTY_RESPONSE' });
    };
}

function jkVariant(overrides = {}) {
    return {
        url: 'https://cdn.example/video.mp4',
        contentKey: null,
        codec: 'h264',
        source: 'app',
        sourceProvider: 'official',
        vid: '123456',
        userAgent: 'okhttp/4.12.0',
        quality: '720p',
        ...overrides,
    };
}

function jkResult(variants) {
    return { ...variants[0], variants, sdkFailure: null };
}

function stubSeams(t, { requestJson, ohgResolve, jkFetch }) {
    const originalRequest = appSource.requestJson;
    const originalOhg = appSource.openhongguoResolve;
    const originalJk = appSource.jkFetchAppPlayUrl;
    appSource.clearEntryCache();
    if (requestJson) appSource.requestJson = requestJson;
    appSource.openhongguoResolve = ohgResolve || (async () => { throw new Error('openhongguo unused'); });
    appSource.jkFetchAppPlayUrl = jkFetch || (async () => { throw new Error('jk unused'); });
    t.after(() => {
        appSource.requestJson = originalRequest;
        appSource.openhongguoResolve = originalOhg;
        appSource.jkFetchAppPlayUrl = originalJk;
        appSource.clearEntryCache();
    });
}

test('ladder success is returned via the fallback stage when the SDK channel fails', async t => {
    let ohgCalls = 0, jkCalls = 0;
    stubSeams(t, {
        requestJson: ladderSuccess('70001'),
        ohgResolve: async () => { ohgCalls++; throw new Error('unused'); },
        jkFetch: async () => { jkCalls++; throw new Error('unused'); },
    });

    const result = await appSource.fetchAppPlayUrl('70001');

    assert.equal(result.url, 'https://qznovelvod.com/video_70001.mp4');
    assert.equal(result.codec, 'h264');
    assert.equal(ohgCalls, 0);
    assert.equal(jkCalls, 1, 'the jk SDK channel always leads (v1.0 order)');
});

test('a ladder codec verdict is final and engages no fallback channel', async t => {
    let ohgCalls = 0, jkCalls = 0;
    const bytevc2Only = async url => {
        if (url.includes('register')) return { code: 0, device_id_str: '999', install_id_str: '888' };
        return {
            code: 0,
            data: {
                '70002': ladderEntry('70002', model => {
                    model.video_list = [{
                        definition: '1080p', quality: '1080p', vtype: 'mp4',
                        main_url: 'https://qznovelvod.com/video_70002.mp4', size: 1000,
                        vwidth: 1080, vheight: 1920, encrypt_info: { encrypt: false },
                        video_meta: { codec_type: 'bytevc2' },
                    }];
                }),
            },
        };
    };
    stubSeams(t, {
        requestJson: bytevc2Only,
        ohgResolve: async () => { ohgCalls++; throw new Error('unused'); },
        jkFetch: async () => { jkCalls++; throw new Error('unused'); },
    });

    await assert.rejects(appSource.fetchAppPlayUrl('70002'), error => error.code === 'UNSUPPORTED_BYTEVC2');
    assert.equal(ohgCalls, 0);
    assert.equal(jkCalls, 1, 'jk led and failed before the ladder ran; the verdict still engages no openhongguo');
});

test('invalid vid and unsupported quality are rejected before any channel runs', async t => {
    let requests = 0, jkCalls = 0;
    stubSeams(t, {
        requestJson: async () => { requests++; throw new Error('unused'); },
        jkFetch: async () => { jkCalls++; return jkResult([jkVariant()]); },
    });

    await assert.rejects(appSource.fetchAppPlayUrl('abc'), /分集编号无效/);
    await assert.rejects(appSource.fetchAppPlayUrl('123456', { quality: '540p' }), /下载清晰度无效/);
    assert.equal(requests, 0);
    assert.equal(jkCalls, 0);
});

test('jk result is mapped onto the historical play-info shape', async t => {
    stubSeams(t, {
        requestJson: ladderEmpty(),
        jkFetch: async () => jkResult([jkVariant({ codec: 'bytevc1', contentKey: '00112233' })]),
    });

    const result = await appSource.fetchAppPlayUrl('123456');

    assert.equal(result.url, 'https://cdn.example/video.mp4');
    assert.equal(result.contentKey, '00112233');
    assert.equal(result.codec, 'hevc', 'bytevc1 is normalized to hevc');
    assert.equal(result.source, 'app');
    assert.equal(result.vid, '123456');
    assert.equal(result.userAgent, 'okhttp/4.12.0');
    assert.equal(result.quality, '720p');
    assert.equal(result.variants.length, 1);
    assert.equal(result.variants[0].codec, 'hevc');
    assert.equal('sourceProvider' in result.variants[0], false);
    assert.equal('sdkFailure' in result, false);
});

test('jk receives quality, allowLowerQuality and a signal, SDK channel only (v1.0 order)', async t => {
    let seen;
    stubSeams(t, {
        requestJson: ladderEmpty(),
        jkFetch: async (vid, options) => { seen = { vid, options }; return jkResult([jkVariant()]); },
    });

    await appSource.fetchAppPlayUrl('123456', { quality: '1080p', allowLowerQuality: true });

    assert.equal(seen.vid, '123456');
    assert.equal(seen.options.quality, '1080p');
    assert.equal(seen.options.allowLowerQuality, true);
    // Exactly jackotom's 'sdk' provider invocation: V8 routes off, SDK
    // preferred and parallel (i.e. tried before the paced V8 queue).
    assert.equal(seen.options.allowSdk, true);
    assert.equal(seen.options.allowV8, false);
    assert.equal(seen.options.preferSdk, true);
    assert.equal(seen.options.parallelSdk, true);
    assert.ok(seen.options.signal instanceof AbortSignal);
});

test('jk never receives allowLowerQuality for the auto quality', async t => {
    let seen;
    stubSeams(t, {
        requestJson: ladderEmpty(),
        jkFetch: async (vid, options) => { seen = options; return jkResult([jkVariant()]); },
    });

    await appSource.fetchAppPlayUrl('123456', { allowLowerQuality: true });

    assert.equal(seen.quality, 'auto');
    assert.equal(seen.allowLowerQuality, false);
});

test('jk ByteVC2 variants are filtered unless the caller opted in', async t => {
    stubSeams(t, {
        requestJson: ladderEmpty(),
        jkFetch: async () => jkResult([
            jkVariant({ codec: 'bytevc2', url: 'https://cdn.example/bvc2.mp4' }),
            jkVariant({ codec: 'h264', url: 'https://cdn.example/h264.mp4' }),
        ]),
    });

    const result = await appSource.fetchAppPlayUrl('123456');

    assert.equal(result.url, 'https://cdn.example/h264.mp4');
    assert.equal(result.variants.length, 1);
    assert.equal(result.variants[0].codec, 'h264');
});

test('jk ByteVC2-only without opt-in surfaces as the ladder error, not the jk gate', async t => {
    stubSeams(t, {
        requestJson: ladderEmpty(),
        jkFetch: async () => jkResult([jkVariant({ codec: 'bytevc2', url: 'https://cdn.example/bvc2.mp4', duration: 42 })]),
    });

    await assert.rejects(appSource.fetchAppPlayUrl('123456'), error => error.code === 'EMPTY_RESPONSE');
});

test('jk ByteVC2 is returned with its duration when the caller opted in', async t => {
    stubSeams(t, {
        requestJson: ladderEmpty(),
        jkFetch: async () => jkResult([jkVariant({ codec: 'bytevc2', url: 'https://cdn.example/bvc2.mp4', duration: 42 })]),
    });

    const result = await appSource.fetchAppPlayUrl('123456', { allowBytevc2: true });

    assert.equal(result.codec, 'bytevc2');
    assert.equal(result.url, 'https://cdn.example/bvc2.mp4');
    assert.equal(result.duration, 42, 'the ByteVC2 plan builder needs the model duration');
});

test('jk HEVC-only with HEVC refused surfaces as the ladder error', async t => {
    stubSeams(t, {
        requestJson: ladderEmpty(),
        jkFetch: async () => jkResult([jkVariant({ codec: 'bytevc1' })]),
    });

    await assert.rejects(
        appSource.fetchAppPlayUrl('123456', { allowHevc: false }),
        error => error.code === 'EMPTY_RESPONSE',
    );
});

test('jk HEVC is accepted when the caller allows the ByteVC2 transcoding path', async t => {
    stubSeams(t, {
        requestJson: ladderEmpty(),
        jkFetch: async () => jkResult([jkVariant({ codec: 'bytevc1' })]),
    });

    const result = await appSource.fetchAppPlayUrl('123456', {
        allowHevc: false,
        allowBytevc2: true,
        allowHevcTranscode: true,
    });

    assert.equal(result.codec, 'hevc');
});

test('jk returning no variants surfaces as the ladder error', async t => {
    stubSeams(t, {
        requestJson: ladderEmpty(),
        jkFetch: async () => ({}),
    });

    await assert.rejects(appSource.fetchAppPlayUrl('123456'), error => error.code === 'EMPTY_RESPONSE');
});
