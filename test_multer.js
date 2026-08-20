try {
    const multer = require('multer');
    const storage = multer.memoryStorage();
    const upload = multer({ storage });
    console.log("Multer loaded successfully");
} catch (err) {
    console.error("Error loading multer:", err);
    process.exit(1);
}
