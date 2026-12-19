const express = require('express');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const { protect, authorize } = require('../middleware/auth');
const MediaAsset = require('../models/MediaAsset');
const { logAdminAction } = require('../utils/auditLogger');

const router = express.Router();

// Configure multer for memory storage
const storage = multer.memoryStorage();
const upload = multer({ 
    storage,
    fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('image/') || file.mimetype.startsWith('video/')) {
            cb(null, true);
        } else {
            cb(new Error('Only images and videos are allowed!'), false);
        }
    }
});

const ALLOWED_UPLOAD_FIELDS = new Set(['images', 'image', 'file', 'media', 'banner', 'coverImage']);
const FOLDER_ALLOWLIST = new Map([
    ['banners', 'zionbazaar/banners'],
    ['banner', 'zionbazaar/banners'],
    ['blogs', 'zionbazaar/blogs'],
    ['blog', 'zionbazaar/blogs'],
    ['products', 'zionbazaar'],
    ['product', 'zionbazaar'],
    ['zionbazaar', 'zionbazaar'],
    ['zionbazaar/banners', 'zionbazaar/banners'],
    ['zionbazaar/blogs', 'zionbazaar/blogs']
]);

// @desc    Upload multiple images/videos to Cloudinary (products, banners, blogs)
// @route   POST /api/upload
// @access  Private/Admin
router.post('/', protect, authorize('admin'), upload.any(), async (req, res, next) => {
    const mediaFiles = req.files
        ? req.files.filter(file => ALLOWED_UPLOAD_FIELDS.has(file.fieldname))
        : [];

    if (mediaFiles.length === 0) {
        return res.status(400).json({
            success: false,
            message: 'Please upload at least one file (field name "images", "image", "file", "banner", or "coverImage")'
        });
    }

    const rawFolderKey = String(req.body?.folder || req.query?.folder || req.body?.type || req.query?.type || '')
        .trim()
        .toLowerCase();
    const targetFolder = FOLDER_ALLOWLIST.get(rawFolderKey) || 'zionbazaar';

    try {
        const uploadPromises = mediaFiles.map(file => {
            return new Promise((resolve, reject) => {
                const uploadStream = cloudinary.uploader.upload_stream(
                    { folder: targetFolder, resource_type: "auto" },
                    (error, result) => {
                        if (error) return reject(error);
                        resolve({
                            url: result.secure_url,
                            public_id: result.public_id,
                        });
                    }
                );
                uploadStream.end(file.buffer);
            });
        });

        const results = await Promise.all(uploadPromises);

        // Non-blocking MediaAsset registration so upload response never fails on audit/media logging
        try {
            const mediaDocs = results.map((item, idx) => ({
                url: item.url,
                publicId: item.public_id || '',
                folder: targetFolder,
                label: String(mediaFiles[idx]?.originalname || '').trim(),
                uploadedBy: req.user?._id || req.user?.id || null,
            }));
            if (mediaDocs.length > 0) {
                await MediaAsset.insertMany(mediaDocs, { ordered: false });
                await logAdminAction(req, {
                    action: 'upload',
                    module: 'media',
                    targetKey: targetFolder,
                    summary: `Uploaded ${mediaDocs.length} media file(s) to ${targetFolder}`,
                });
            }
        } catch (mediaErr) {
            console.warn('[MediaAsset] Failed to auto-log upload:', mediaErr.message);
        }

        res.status(200).json({
            success: true,
            message: 'Files uploaded successfully',
            data: results, // Returns an array of {url, public_id}
        });
    } catch (error) {
        next(error);
    }
});

module.exports = router;
