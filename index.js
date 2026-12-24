import express from "express";
import 'dotenv/config';
import { MongoClient } from 'mongodb';

const app = express();
const PORT = 8000;

app.use(cors());
app.use(express.json());

const client = new MongoClient(process.env.MONGODB_URI);

export async function connectToMongoDB() {
  try {
    await client.connect();
    console.log("You successfully connected to MongoDB!");
    return client;
  } catch (err) {
    console.dir(err);
  }
}

const MongoClient = await connectToMongoDB();

const db = MongoClient.db("PizzaHub");



//http://localhost:8000

app.get("/", (req, res) => {
  res.send("PizzaHub Server is running");
});

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
})