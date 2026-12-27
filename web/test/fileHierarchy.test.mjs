import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildDirectoryLevel,
  clampValidFolderPath,
  encodeUploadTargetPath,
  isPathPrefix,
  resolveFileHierarchyPath,
  splitPathSegments,
} from '../app/src/fileHierarchy.ts';

function makeFile(overrides) {
  return {
    id: overrides.id ?? 'file_0001',
    blobId: 'blob_0001',
    backend: overrides.backend ?? 'visuhive',
    title: overrides.title ?? 'sample.txt',
    fileName: overrides.fileName ?? 'sample.txt',
    mimeType: overrides.mimeType ?? 'text/plain',
    size: overrides.size ?? 100,
    sha256: '0'.repeat(64),
    group: overrides.group,
    protected: overrides.protected ?? false,
    access: overrides.access ?? 'normal',
    createdAt: overrides.createdAt ?? '2026-12-01T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-12-01T00:00:00.000Z',
  };
}

test('splitPathSegments 清洗空白、空段、. 与 ..', () => {
  assert.deepEqual(splitPathSegments(undefined), []);
  assert.deepEqual(splitPathSegments(null), []);
  assert.deepEqual(splitPathSegments(''), []);
  assert.deepEqual(splitPathSegments('  / / ./../  '), []);
  assert.deepEqual(
    splitPathSegments(' /作品帰档/ ./高中作品 /../作品/ '),
    ['作品帰档', '高中作品', '作品'],
  );
});

test('resolveFileHierarchyPath 解析多级路径、无分组、单层、group 自带 / 与前缀去重', () => {
  assert.deepEqual(
    resolveFileHierarchyPath({
      group: '作品帰档',
      title: '高中作品/作品/2014-10-01 155735.jpg',
      fileName: '2014-10-01 155735.jpg',
    }),
    {
      folderSegments: ['作品帰档', '高中作品', '作品'],
      leafTitle: '2014-10-01 155735.jpg',
      folderPathKey: '作品帰档/高中作品/作品',
    },
  );

  assert.deepEqual(
    resolveFileHierarchyPath({
      group: '作品帰档',
      title: '角色表演课.pptx',
      fileName: '角色表演课.pptx',
    }),
    {
      folderSegments: ['作品帰档'],
      leafTitle: '角色表演课.pptx',
      folderPathKey: '作品帰档',
    },
  );

  assert.deepEqual(
    resolveFileHierarchyPath({
      group: '',
      title: 'notes.txt',
      fileName: 'notes.txt',
    }),
    {
      folderSegments: [],
      leafTitle: 'notes.txt',
      folderPathKey: '',
    },
  );

  assert.deepEqual(
    resolveFileHierarchyPath({
      group: '',
      title: '高中作品/速写.jpg',
      fileName: '速写.jpg',
    }),
    {
      folderSegments: ['高中作品'],
      leafTitle: '速写.jpg',
      folderPathKey: '高中作品',
    },
  );

  // group 自带 `/` 且 title 重复携带该前缀时自动去重
  assert.deepEqual(
    resolveFileHierarchyPath({
      group: '作品帰档/高中作品',
      title: '作品帰档/高中作品/作品/速写01.jpg',
      fileName: '速写01.jpg',
    }),
    {
      folderSegments: ['作品帰档', '高中作品', '作品'],
      leafTitle: '速写01.jpg',
      folderPathKey: '作品帰档/高中作品/作品',
    },
  );

  // title 为空或含非法相对段时回退 fileName
  assert.deepEqual(
    resolveFileHierarchyPath({
      group: ' ./docs/.. ',
      title: '   ',
      fileName: 'fallback.pdf',
    }),
    {
      folderSegments: ['docs'],
      leafTitle: 'fallback.pdf',
      folderPathKey: 'docs',
    },
  );
});

test('buildDirectoryLevel 正确聚合多层文件夹统计、子目录数、后代 ID、存储源、保护/保密标记与预览名', () => {
  const files = [
    makeFile({
      id: 'f_root',
      group: '',
      title: '未分组说明.md',
      fileName: 'readme.md',
      size: 512,
      updatedAt: '2026-12-20T10:00:00.000Z',
    }),
    makeFile({
      id: 'f_w1',
      group: '作品帰档',
      title: '高中作品/作品/2014-10-01 155735.jpg',
      fileName: '2014-10-01 155735.jpg',
      size: 1000,
      backend: 'neco-linux',
      updatedAt: '2026-12-21T08:00:00.000Z',
    }),
    makeFile({
      id: 'f_w2',
      group: '作品帰档',
      title: '高中作品/作品/2014-10-02 180000.jpg',
      fileName: '2014-10-02 180000.jpg',
      size: 2000,
      backend: 'visuhive',
      protected: true,
      updatedAt: '2026-12-25T12:00:00.000Z',
    }),
    makeFile({
      id: 'f_w3',
      group: '作品帰档',
      title: '猿辅导作品/宣传图.png',
      fileName: '宣传图.png',
      size: 3000,
      backend: 'google-drive',
      access: 'secret',
      updatedAt: '2026-12-22T09:00:00.000Z',
    }),
    makeFile({
      id: 'f_w4',
      group: '作品帰档',
      title: '角色表演课.pptx',
      fileName: '角色表演课.pptx',
      size: 4000,
      backend: 'visuhive',
      updatedAt: '2026-12-19T07:00:00.000Z',
    }),
    makeFile({
      id: 'f_cert',
      group: '証明書',
      title: '成绩单.pdf',
      fileName: 'transcript.pdf',
      size: 500,
      updatedAt: '2026-12-18T00:00:00.000Z',
    }),
  ];

  // 根目录层级
  const root = buildDirectoryLevel(files, []);
  assert.deepEqual(root.folders.map((f) => f.name), ['証明書', '作品帰档'].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN')));
  assert.deepEqual(root.directFiles.map((d) => d.file.id), ['f_root']);
  assert.equal(root.directFiles[0].leafTitle, '未分组说明.md');
  assert.equal(root.totalFiles, 6);
  assert.equal(root.totalBytes, 11012);

  const archiveFolder = root.folders.find((f) => f.name === '作品帰档');
  assert.ok(archiveFolder);
  assert.deepEqual(archiveFolder.path, ['作品帰档']);
  assert.equal(archiveFolder.pathKey, '作品帰档');
  assert.equal(archiveFolder.fileCount, 4);
  assert.equal(archiveFolder.subfolderCount, 2);
  assert.equal(archiveFolder.totalBytes, 10000);
  assert.deepEqual(archiveFolder.descendantIds, ['f_w1', 'f_w2', 'f_w3', 'f_w4']);
  assert.equal(archiveFolder.latestUpdatedAt, '2026-12-25T12:00:00.000Z');
  // 存储源稳定顺序：visuhive, neco-linux, google-drive
  assert.deepEqual(archiveFolder.backends, ['visuhive', 'neco-linux', 'google-drive']);
  assert.equal(archiveFolder.hasProtected, true);
  assert.equal(archiveFolder.hasSecret, true);
  // previewNames 优先直接子目录名，再补直接文件名（最多 3 项）
  assert.equal(archiveFolder.previewNames.length, 3);
  assert.equal(archiveFolder.previewNames[2], '角色表演课.pptx');
  assert.equal(archiveFolder.directEntryCount, 3);

  // 一级目录「作品帰档」下
  const lvl1 = buildDirectoryLevel(files, ['作品帰档']);
  assert.equal(lvl1.folders.length, 2);
  assert.deepEqual(lvl1.directFiles.map((d) => d.file.id), ['f_w4']);
  assert.equal(lvl1.directFiles[0].leafTitle, '角色表演课.pptx');
  const highSchool = lvl1.folders.find((f) => f.name === '高中作品');
  assert.ok(highSchool);
  assert.equal(highSchool.fileCount, 2);
  assert.equal(highSchool.subfolderCount, 1);
  assert.deepEqual(highSchool.descendantIds, ['f_w1', 'f_w2']);
  assert.deepEqual(highSchool.previewNames, ['作品']);
  assert.equal(highSchool.directEntryCount, 1);

  // 三级目录「作品帰档 / 高中作品 / 作品」下：保持输入顺序并去除冗余前缀
  const lvl3 = buildDirectoryLevel(files, ['作品帰档', '高中作品', '作品']);
  assert.equal(lvl3.folders.length, 0);
  assert.deepEqual(lvl3.directFiles.map((d) => d.file.id), ['f_w1', 'f_w2']);
  assert.deepEqual(lvl3.directFiles.map((d) => d.leafTitle), [
    '2014-10-01 155735.jpg',
    '2014-10-02 180000.jpg',
  ]);
});

test('clampValidFolderPath 在空目录时逐级回退到最近有效父目录或根目录', () => {
  const files = [
    makeFile({ id: 'f1', group: '作品帰档', title: '高中作品/速写.jpg', fileName: '速写.jpg' }),
  ];

  assert.deepEqual(clampValidFolderPath(files, []), []);
  assert.deepEqual(clampValidFolderPath(files, ['作品帰档', '高中作品']), ['作品帰档', '高中作品']);
  // 深层子目录已空，回退到父目录 ['作品帰档', '高中作品']
  assert.deepEqual(clampValidFolderPath(files, ['作品帰档', '高中作品', '作品']), ['作品帰档', '高中作品']);
  // 兄弟目录不存在，回退到 ['作品帰档']
  assert.deepEqual(clampValidFolderPath(files, ['作品帰档', '不存在的目录', '深层']), ['作品帰档']);
  // 顶层不存在，回退到根目录 []
  assert.deepEqual(clampValidFolderPath(files, ['已删分组', '子目录']), []);
  // 空文件列表回退到 []
  assert.deepEqual(clampValidFolderPath([], ['作品帰档']), []);
  assert.equal(isPathPrefix(['a', 'b'], ['a']), true);
  assert.equal(isPathPrefix(['a'], ['a', 'b']), false);
});

test('encodeUploadTargetPath 覆盖根目录、一级目录、多级子目录及超长文件名截断边界', () => {
  // 根目录无输入
  assert.deepEqual(encodeUploadTargetPath([], '', 'notes.txt'), {
    group: undefined,
    title: undefined,
    targetSegments: [],
  });

  // 根目录一级输入
  assert.deepEqual(encodeUploadTargetPath([], 'docs', 'notes.txt'), {
    group: 'docs',
    title: undefined,
    targetSegments: ['docs'],
  });

  // 根目录多级输入
  assert.deepEqual(encodeUploadTargetPath([], '作品帰档/高中作品/作品', 'sketch.jpg'), {
    group: '作品帰档',
    title: '高中作品/作品/sketch.jpg',
    targetSegments: ['作品帰档', '高中作品', '作品'],
  });

  // 在子目录下上传（不填额外子目录）
  assert.deepEqual(encodeUploadTargetPath(['作品帰档', '高中作品'], '', 'a.png'), {
    group: '作品帰档',
    title: '高中作品/a.png',
    targetSegments: ['作品帰档', '高中作品'],
  });

  // 在子目录下上传并填写子目录
  assert.deepEqual(encodeUploadTargetPath(['作品帰档', '高中作品'], '作品/素描', 'b.png'), {
    group: '作品帰档',
    title: '高中作品/作品/素描/b.png',
    targetSegments: ['作品帰档', '高中作品', '作品', '素描'],
  });

  // 超长文件名（> 200 字符）：保留完整子路径前缀与扩展名，总长 <= 200
  const longBase = `${'a'.repeat(240)}.jpeg`;
  const encodedLong = encodeUploadTargetPath(['作品帰档', '高中作品'], '作品', longBase);
  assert.equal(encodedLong.group, '作品帰档');
  assert.ok(encodedLong.title);
  assert.ok(encodedLong.title.length <= 200, `title 长度应 <= 200，实际为 ${encodedLong.title.length}`);
  assert.ok(encodedLong.title.startsWith('高中作品/作品/'), '必须完整保留子路径前缀');
  assert.ok(encodedLong.title.endsWith('.jpeg'), '必须保留扩展名');

  // 超长文件名无扩展名
  const longNoExt = 'x'.repeat(250);
  const encodedNoExt = encodeUploadTargetPath(['g1'], 's1/s2', longNoExt);
  assert.ok(encodedNoExt.title);
  assert.ok(encodedNoExt.title.length <= 200);
  assert.ok(encodedNoExt.title.startsWith('s1/s2/'));

  // 极端长子目录路径 + 超长文件名
  const longSub = `${'d'.repeat(80)}/${'e'.repeat(80)}`;
  const encodedLongSub = encodeUploadTargetPath(['g1'], longSub, `${'f'.repeat(100)}.pdf`);
  assert.equal(encodedLongSub.group, 'g1');
  assert.ok(encodedLongSub.title);
  assert.ok(encodedLongSub.title.length <= 200);
  assert.ok(encodedLongSub.title.includes('/'));
  assert.ok(encodedLongSub.title.endsWith('.pdf'));

  // 空/非法文件名回退 upload.bin
  assert.deepEqual(encodeUploadTargetPath(['g1', 'sub'], '', '../'), {
    group: 'g1',
    title: 'sub/upload.bin',
    targetSegments: ['g1', 'sub'],
  });
});
