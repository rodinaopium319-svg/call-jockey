import assert from 'node:assert/strict';
import test from 'node:test';

const { isTiktokUrl, plainTiktokError, tiktokUrlIn } = await import('./tiktok.js');

test('TikTok links are recognised, including the short ones the app shares', () => {
	for (const link of [
		'https://www.tiktok.com/@scout2015/video/6718335390845095173',
		'https://vm.tiktok.com/ZMabcdefg/',
		'https://vt.tiktok.com/ZSxyz/',
		'شوف ده https://www.tiktok.com/@someone/video/123',
	]) {
		assert.equal(isTiktokUrl(link), true, link);
	}
	for (const other of ['https://youtu.be/abc', 'https://example.com/tiktok', 'مفيش لينك', '']) {
		assert.equal(isTiktokUrl(other), false, other);
	}
});

test('the link is found inside a normal sentence', () => {
	assert.equal(tiktokUrlIn('خد الفيديو ده https://vm.tiktok.com/ZMabc/ جامد'), 'https://vm.tiktok.com/ZMabc/');
	assert.equal(tiktokUrlIn('https://youtu.be/abc'), null);
	assert.equal(tiktokUrlIn(''), null);
});

test("TikTok's refusals are said in plain words", () => {
	assert.match(plainTiktokError('ERROR: [TikTok] 123: Unexpected response from webpage request'), /تيك توك/);
	assert.match(plainTiktokError('ERROR: video is private'), /مش متاح/);
	assert.match(plainTiktokError('ERROR: Unsupported URL: https://x'), /مش لينك/);
	assert.equal(plainTiktokError('', ''), 'مقدرتش أنزّل الفيديو ده.');
});
