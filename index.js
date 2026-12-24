import express from "express";
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import cors from "cors";
import { dashboardRoutes } from "./dashboard.js";
const app = express();
const PORT = process.env.PORT || 8000;

const authOrigin = new URL(process.env.BETTER_AUTH_URL || "http://localhost:3000").origin;
app.use(cors({ origin: authOrigin, exposedHeaders: ["X-Total-Count"] }));

const client = new MongoClient(process.env.MONGODB_URI);

export async function connectToMongoDB() {
  try {
    await client.connect();
    console.log("You successfully connected to MongoDB!");
    return client;
  } catch (err) {
    console.dir(err);
    throw err;
  }
}

const mongoClient = await connectToMongoDB();

const db = mongoClient.db("PizzaHub");

app.use(express.json());
app.use("/api", dashboardRoutes(db, mongoClient, authOrigin));
app.use("/api", (req, res) => res.status(404).json({ message: "API endpoint not found." }));


//http://localhost:8000

app.get("/", (req, res) => {
  res.send("PizzaHub Server is running");
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (!error.status || error.status >= 500) console.error(error.message);
  res.status(error.status || 500).json({
    message: error.status && error.status < 500 ? error.message : "Something went wrong. Try again.",
  });
});

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
})
