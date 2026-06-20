const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { exec } = require('child_process');
const { promisify } = require('util');
const { v4: uuidv4 } = require('uuid');
require('dotenv').config();

const app = express();
const execAsync = promisify(exec);

// Configuration
const PORT = process.env.PORT || 3000;
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const TEMP_DIR = path.join(__dirname, 'temp');

// Create directories if they don't exist
[UPLOAD_DIR, TEMP_DIR].forEach(dir => {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
});

// Middleware
app.use(cors());
app.use(express.json());

// Serve static files (for testing)
app.use('/uploads', express.static(UPLOAD_DIR));

// Utility function to validate YouTube URL
function isValidYouTubeURL(url) {
    const youtubeRegex = /^(https?:\/\/)?(www\.)?(youtube|youtu|youtube-nocookie)\.(com|be)\//;
    return youtubeRegex.test(url);
}

// Utility function to extract video ID
function extractVideoId(url) {
    const patterns = [
        /(?:https?:\/\/)?(?:www\.)?youtube\.com\/watch\?.*v=([a-zA-Z0-9_-]{11})/,
        /(?:https?:\/\/)?(?:www\.)?youtube\.com\/embed\/([a-zA-Z0-9_-]{11})/,
        /(?:https?:\/\/)?(?:www\.)?youtube\.com\/shorts\/([a-zA-Z0-9_-]{11})/,
        /(?:https?:\/\/)?(?:www\.)?youtube\.com\/live\/([a-zA-Z0-9_-]{11})/,
        /(?:https?:\/\/)?youtu\.be\/([a-zA-Z0-9_-]{11})/,
        /(?:https?:\/\/)?music\.youtube\.com\/watch\?.*v=([a-zA-Z0-9_-]{11})/,
    ];

    for (let pattern of patterns) {
        const match = url.match(pattern);
        if (match && match[1]) {
            return match[1];
        }
    }
    return null;
}

// Utility function to sanitize filename
function sanitizeFilename(filename) {
    return filename
        .replace(/[^a-zA-Z0-9_\-. ]/g, '_')
        .replace(/\s+/g, '_')
        .substring(0, 100);
}

// Health check endpoint
app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', message: 'Server is running' });
});

// Get video info endpoint
app.post('/api/video-info', async (req, res) => {
    try {
        const { url } = req.body;

        if (!url) {
            return res.status(400).json({ error: 'URL is required' });
        }

        if (!isValidYouTubeURL(url)) {
            return res.status(400).json({ error: 'Invalid YouTube URL' });
        }

        // Use yt-dlp to get video info
        const ytdlpPath = fs.existsSync('/opt/venv/bin/yt-dlp') ? '/opt/venv/bin/yt-dlp' : 'yt-dlp';
        const command = `${ytdlpPath} --dump-json --no-warnings "${url}"`;
        const { stdout } = await execAsync(command, { timeout: 30000 });
        const videoInfo = JSON.parse(stdout);

        res.json({
            success: true,
            title: videoInfo.title || 'YouTube Audio',
            duration: videoInfo.duration || 0,
            thumbnail: videoInfo.thumbnail || '',
            videoId: extractVideoId(url) || '',
        });
    } catch (error) {
        console.error('Video info error:', error);
        res.status(500).json({ 
            error: 'Failed to fetch video information',
            details: error.message 
        });
    }
});

// Convert and download endpoint
app.post('/api/convert', async (req, res) => {
    const conversionId = uuidv4();
    const tempAudioPath = path.join(TEMP_DIR, `${conversionId}_audio.m4a`);
    const outputPath = path.join(UPLOAD_DIR, `${conversionId}.mp3`);

    try {
        const { url, title } = req.body;

        if (!url) {
            return res.status(400).json({ error: 'URL is required' });
        }

        if (!isValidYouTubeURL(url)) {
            return res.status(400).json({ error: 'Invalid YouTube URL' });
        }

        // Step 1: Download audio using yt-dlp
        console.log(`[${conversionId}] Starting download...`);
        // Use full path to yt-dlp in venv if it exists, otherwise use system yt-dlp
        const ytdlpPath = fs.existsSync('/opt/venv/bin/yt-dlp') ? '/opt/venv/bin/yt-dlp' : 'yt-dlp';
        const downloadCommand = `${ytdlpPath} -f "bestaudio[ext=m4a]/bestaudio" --extract-audio --audio-format m4a --audio-quality 192 -o "${tempAudioPath}" "${url}"`;
        
        await execAsync(downloadCommand, { 
            timeout: 120000,
            maxBuffer: 1024 * 1024 * 10 // 10MB buffer
        });

        // Step 2: Convert to MP3 using ffmpeg
        console.log(`[${conversionId}] Converting to MP3...`);
        const convertCommand = `ffmpeg -i "${tempAudioPath}" -q:a 0 -map a "${outputPath}" -y`;
        
        await execAsync(convertCommand, { 
            timeout: 60000,
            maxBuffer: 1024 * 1024 * 10 
        });

        // Step 3: Clean up temp file
        if (fs.existsSync(tempAudioPath)) {
            fs.unlinkSync(tempAudioPath);
        }

        // Get file size
        const stats = fs.statSync(outputPath);
        const filename = sanitizeFilename(title || 'audio') + '.mp3';

        console.log(`[${conversionId}] Conversion complete`);

        res.json({
            success: true,
            downloadUrl: `/uploads/${conversionId}.mp3`,
            filename: filename,
            fileSize: stats.size,
            conversionId: conversionId,
        });

    } catch (error) {
        console.error(`[${conversionId}] Conversion error:`, error);
        
        // Clean up temp files on error
        [tempAudioPath, outputPath].forEach(file => {
            if (fs.existsSync(file)) {
                try {
                    fs.unlinkSync(file);
                } catch (e) {
                    console.error(`Failed to delete ${file}:`, e);
                }
            }
        });

        res.status(500).json({ 
            error: 'Conversion failed',
            details: error.message,
            conversionId: conversionId
        });
    }
});

// Download endpoint with custom filename
app.get('/api/download/:conversionId', (req, res) => {
    try {
        const { conversionId } = req.params;
        const { filename } = req.query;

        const filepath = path.join(UPLOAD_DIR, `${conversionId}.mp3`);

        if (!fs.existsSync(filepath)) {
            return res.status(404).json({ error: 'File not found' });
        }

        const downloadFilename = filename 
            ? sanitizeFilename(filename) 
            : `${conversionId}.mp3`;

        res.download(filepath, downloadFilename);
    } catch (error) {
        console.error('Download error:', error);
        res.status(500).json({ error: 'Download failed' });
    }
});

// Cleanup endpoint (remove old files)
app.post('/api/cleanup', (req, res) => {
    try {
        const { conversionId } = req.body;

        if (!conversionId) {
            return res.status(400).json({ error: 'conversionId is required' });
        }

        const filepath = path.join(UPLOAD_DIR, `${conversionId}.mp3`);

        if (fs.existsSync(filepath)) {
            fs.unlinkSync(filepath);
            res.json({ success: true, message: 'File deleted' });
        } else {
            res.status(404).json({ error: 'File not found' });
        }
    } catch (error) {
        console.error('Cleanup error:', error);
        res.status(500).json({ error: 'Cleanup failed' });
    }
});

// Error handling middleware
app.use((err, req, res, next) => {
    console.error('Unhandled error:', err);
    res.status(500).json({ 
        error: 'Internal server error',
        message: err.message 
    });
});

// Start server
app.listen(PORT, () => {
    console.log(`🎵 YouTube to MP3 Backend Server running on port ${PORT}`);
    console.log(`📁 Upload directory: ${UPLOAD_DIR}`);
    console.log(`📁 Temp directory: ${TEMP_DIR}`);
    console.log(`✅ yt-dlp and ffmpeg are ready`);
});
