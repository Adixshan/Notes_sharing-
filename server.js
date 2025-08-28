const express = require("express");
const multer = require("multer");
const mongoose = require("mongoose");
const cloudinary = require("cloudinary").v2;
const dotenv = require("dotenv");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const cookieParser = require("cookie-parser");

dotenv.config();
const app = express();

// Allow frontend to send cookies
app.use(cors({
  origin: "http://localhost:3000", // change to your frontend URL
  credentials: true
}));
app.use(express.json());
app.use(cookieParser());
app.use(express.static("public"));

// MongoDB connection (unchanged)
mongoose.connect(process.env.MONGO_URI, {
  useNewUrlParser: true,
  useUnifiedTopology: true,
})
.then(() => console.log("✅ MongoDB connected"))
.catch(err => console.error("❌ MongoDB connection error:", err));

// Cloudinary config (unchanged)
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// Multer setup (unchanged)
const storage = multer.diskStorage({});
const upload = multer({ storage });

// User Schema (unchanged)
const fileSubSchema = new mongoose.Schema({
  originalName: String,
  area: String,
  fileUrl: String,
  uploadedAt: { type: Date, default: Date.now },
  shortNote: { type: String, default: "" }
});

const userSchema = new mongoose.Schema({
  email: { type: String, required: true, unique: true },
  password: String,
  name: String,
  uploads: [fileSubSchema],
  notes: { type: [String], default: [] }
});

const User = mongoose.model("User", userSchema);

// Helper: Authenticate Middleware
function authenticate(req, res, next) {
  const token = req.cookies.token;
  if (!token) return res.status(401).json({ message: "Not authenticated" });

  jwt.verify(token, process.env.JWT_SECRET, (err, decoded) => {
    if (err) return res.status(401).json({ message: "Invalid token" });
    req.user = decoded;
    next();
  });
}

// Signup (unchanged)
app.post("/signup", async (req, res) => {
  const { email, password, name } = req.body;
  try {
    const existingUser = await User.findOne({ email });
    if (existingUser) return res.status(400).json({ message: "Email already registered" });

    const newUser = new User({ email, password, name, uploads: [] });
    await newUser.save();
    res.status(200).json({ message: "Signup successful" });
  } catch (err) {
    res.status(500).json({ message: "Server error" });
  }
});

// Login with JWT + HttpOnly cookie
app.post("/login", async (req, res) => {
  const { email, password } = req.body;
  try {
    const user = await User.findOne({ email });
    if (!user || user.password !== password) {
      return res.status(401).json({ message: "Invalid credentials" });
    }

    // Create JWT
    const token = jwt.sign(
      { id: user._id, email: user.email },
      process.env.JWT_SECRET,
      { expiresIn: "1h" }
    );

    // Store token in HttpOnly cookie
    res.cookie("token", token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production", // true in production
      sameSite: "strict",
      maxAge: 60 * 60 * 1000 // 1 hour
    });

    res.json({ message: "Login successful" });
  } catch (err) {
    res.status(500).json({ message: "Server error" });
  }
});

// Logout: clear cookie
app.post("/logout", (req, res) => {
  res.clearCookie("token", { httpOnly: true, sameSite: "strict", secure: process.env.NODE_ENV === "production" });
  res.json({ message: "Logged out" });
});

// Get current user info
app.get("/me", authenticate, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select("name email");
    res.json(user);
  } catch (err) {
    res.status(500).json({ message: "Server error" });
  }
});


/////////////////////////////////


app.get("/search-notes", async (req, res) => {
  const query = req.query.q;

  if (!query) return res.status(400).json([]);

  try {
    const users = await User.find({
      $or: [
        { email: { $regex: query, $options: "i" } },
        { "uploads.originalName": { $regex: query, $options: "i" } },
        { "uploads.area": { $regex: query, $options: "i" } }
      ]
    });

    const results = [];

    users.forEach(user => {
      user.uploads.forEach(file => {
        if (
          file.originalName.toLowerCase().includes(query.toLowerCase()) ||
          file.area.toLowerCase().includes(query.toLowerCase())
        ) {
          results.push({
            ...file.toObject(),
            email: user.email
          });
        }
      });
    });

    res.json(results);
  } catch (err) {
    console.error("Error during search:", err);
    res.status(500).json([]);
  }
});


// POST: Upload File
app.post("/profile/upload", upload.single("file"), async (req, res) => {
  try {
    const { email, originalName, area } = req.body;
    console.log("Received upload request:", { email, originalName, area });
    if (!req.file) return res.status(400).json({ error: "No file uploaded." });
    if (!email || !originalName || !area) {
      return res.status(400).json({ error: "Missing required fields." });
    }

    const allowedMimeTypes = ["image/png", "image/jpeg", "image/jpg", "application/pdf"];
    if (!allowedMimeTypes.includes(req.file.mimetype)) {
      fs.unlinkSync(req.file.path);
      return res.status(400).json({ error: "Only image or PDF files are allowed." });
    }

    const resourceType = req.file.mimetype === "application/pdf" ? "raw" : "image";
    const result = await cloudinary.uploader.upload(req.file.path, {
      resource_type: resourceType,
      folder: "uploads",
    });

    const fileEntry = {
      originalName,
      area,
      fileUrl: result.secure_url,
      uploadedAt: new Date(),
    };
    console.log("File uploaded to Cloudinary:", fileEntry);

    let user = await User.findOne({ email });
    if (!user) {
      user = new User({ email, uploads: [fileEntry] });
    } else {
      user.uploads.push(fileEntry);
    }

    await user.save();
    fs.unlinkSync(req.file.path);
    res.status(200).json({ message: "✅ File uploaded successfully!" });
  console.log("File upload process completed for:", email);
  } catch (err) {
    console.error("❌ Upload error:", err);
    res.status(500).json({ error: "Upload failed", details: err.message });
  }
});

// GET: Fetch Uploaded Files for a User
app.get("/profile/upload", async (req, res) => {
  const { email } = req.query;
  if (!email) return res.status(400).json({ error: "email is missing" });

  try {
    const user = await User.findOne({ email });
    if (!user) return res.status(200).json([]);
    res.status(200).json(user.uploads);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch uploads" });
  }
});

app.get("/view/:fileId", async (req, res) => {
  const { fileId } = req.params;

  try {
    const user = await User.findOne({ "uploads._id": fileId });
    if (!user) return res.status(404).send("File not found");

    const file = user.uploads.id(fileId);
    if (!file) return res.status(404).send("File not found");

    const encodedUrl = encodeURIComponent(file.fileUrl);
    res.redirect(`/viewer.html?file=${encodedUrl}`);
  } catch (err) {
    console.error(err);
    res.status(500).send("Server error");
  }
});

app.post("/save-note", async (req, res) => {
  const { email, note } = req.body;
  console.log("note request received:", { note});

  if (!email || !note) {
    return res.status(400).json({ message: "Email and note are required." });
  }

  try {
    const user = await User.findOne({ email });

    if (!user) {
      console.log("User not found for email:", email);
      return res.status(404).json({ message: "User not found." });
    }

   if (!user.notes) {
  user.notes = [];
}
user.notes.push(note);
await user.save();

   console.log("Note saved successfully for user:", email);
    res.json({ message: "Note saved successfully." });
  } catch (err) {
    console.error("Error saving note:", err);
    res.status(500).json({ message: "Server error." });
  }
});


app.get("/get-notes", async (req, res) => {
  const { email } = req.query;

  if (!email) {
    return res.status(400).json({ message: "Email is required." });
  }

  try {
    const user = await User.findOne({ email });
    if (!user) {
      return res.status(404).json({ message: "User not found." });
    }

    res.json({ notes: user.notes || [] });
  } catch (err) {
    console.error("Error fetching notes:", err);
    res.status(500).json({ message: "Server error." });
  }
});

// Delete note route
app.post("/delete-note", async (req, res) => {
  const { email, note } = req.body;
  console.log("Delete note request received:", { note });

  if (!email || !note) {
    return res.status(400).json({ success: false, error: "Missing email or note" });
  }

  try {
    const result = await User.updateOne(
      { email: email },
      { $pull: { notes: note } }   // removes the note string
    );
    console.log("Delete note result:", result);

    if (result.modifiedCount > 0) {
      res.json({ success: true });
      console.log("Note deleted successfully for user:", email);
    } else {
      res.status(404).json({ success: false, error: "Note not found" });
      console.log("Note not found for user:", email);
    }
  } catch (err) {
    console.error("❌ Error deleting note:", err);
    res.status(500).json({ success: false, error: "Server error" });
  }
});



// ... Keep your existing upload/search/notes routes
// You can replace `email` in those routes with `req.user.email` if you want them protected

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`🚀 Server running on http://localhost:${PORT}`));
