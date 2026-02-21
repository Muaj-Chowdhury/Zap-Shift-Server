const express = require("express");
const cors = require("cors");
const app = express();
require("dotenv").config();
const port = process.env.PORT || 3000;
const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");

const crypto = require("crypto");

const admin = require("firebase-admin");

const serviceAccount = require("./zap-shift--firebase-adminsdk.json");

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

function generateTrackingId() {
  const prefix = "PAY";
  const d = new Date();
  const date = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(
    2,
    "0"
  )}${String(d.getDate()).padStart(2, "0")}`;

  const random = crypto.randomBytes(3).toString("hex").toUpperCase(); // 6 chars
  return `${prefix}-${date}-${random}`;
}

// middleware

app.use(express.json());
app.use(cors());

const verifyFBToken = async (req, res, next) => {
  console.log("headers in the middleware", req.headers.authorization);
  const token = req.headers.authorization;
  if (!token) {
    return res.status(401).send({ message: "unauthorized access" });
  }

  try {
    const idToken = token.split(" ")[1];
    const decoded = await admin.auth().verifyIdToken(idToken);
    console.log("decoded in the token", decoded);
    req.decoded_email = decoded.email;
    next();
  } catch (err) {
    return res.status(401).send({ message: "unauthorized access" });
  }
};

const uri = `mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASS}@cluster0.kw3z4m2.mongodb.net/?appName=Cluster0`;
const stripe = require("stripe")(process.env.STRIPE_SECRET);

// Create a MongoClient with a MongoClientOptions object to set the Stable API version
const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

async function run() {
  try {
    // Connect the client to the server	(optional starting in v4.7)
    await client.connect();

    const db = client.db("zap-shift-db");
    const userCollection = db.collection("users");
    const parcelsCollection = db.collection("parcels");
    const paymentCollection = db.collection("payments");
    const ridersCollection = db.collection("riders");

    // middle before allowing admin activity
    // must be used after verify FB token
    const verifyAdmin = async (req, res, next) => {
      const email = req.decoded_email;
      const query = { email };

      const user = await userCollection.findOne(query);

      if (!user || user.role !== "admin") {
        return res.status(403).send({ message: "forbidden access" });
      }
      next();
    };

    // user related apis------------------------------------------

    // save user info
    app.post("/users", async (req, res) => {
      const user = req.body;
      user.role = "user";
      user.created_at = new Date();

      const userExists = await userCollection.findOne({ email: user.email });
      if (userExists) {
        return res.send({ message: "user exists" });
      }

      const result = await userCollection.insertOne(user);
      res.send(result);
    });
    // get all users for admin
    app.get("/users", verifyFBToken, async (req, res) => {
      const searchText = req.query.searchText;
      const query = {};

      if (searchText) {
        query.$or = [
          { displayName: { $regex: searchText, $options: "i" } },
          { email: { $regex: searchText, $options: "i" } },
        ];
      }
      const result = await userCollection
        .find(query)
        .sort({ created_at: -1 })
        .limit(5)
        .toArray();
      res.send(result);
    });

    app.get("/users/:id", async (req, res) => {});

    // get a user's role
    app.get("/users/:email/role", async (req, res) => {
      const email = req.params.email;
      const query = { email };
      const user = await userCollection.findOne(query);
      res.send({ role: user?.role || "user" });
    });
    // update a user's role
    app.patch(
      "/users/:id/role",
      verifyFBToken,
      verifyAdmin,
      async (req, res) => {
        const role = req.body.role;
        const id = req.params.id;
        const updatedDoc = {
          $set: {
            role: role,
          },
        };
        const result = await userCollection.updateOne(
          { _id: new ObjectId(id) },
          updatedDoc
        );

        res.send(result);
      }
    );

    // rider related apis------------------------------------------

    // save become-rider request
    app.post("/riders", async (req, res) => {
      const rider = req.body;
      rider.status = "pending";
      rider.createdAt = new Date();

      const result = await ridersCollection.insertOne(rider);
      res.send(result);
    });

    // update rider status by admin
    app.patch("/riders/:id", verifyFBToken, verifyAdmin, async (req, res) => {
      const status = req.body.status;
      const id = req.params.id;
      const updatedDoc = {
        $set: {
          status: status,
          workStatus: "available",
        },
      };
      const result = await ridersCollection.updateOne(
        {
          _id: new ObjectId(id),
        },
        updatedDoc
      );

      if (status === "approved") {
        const email = req.body.email;
        const updatedUser = {
          $set: {
            role: "rider",
          },
        };
        const userResult = await userCollection.updateOne(
          { email },
          updatedUser
        );
      }

      res.send(result);
    });

    // Assign Riders : get the riders to assign rider for parcel matched with query status and district to match with sender district
    app.get("/riders", async (req, res) => {
      const query = {};
      const { status, district, workStatus } = req.query;
      if (status) {
        query.status = status;
      }
      if (district) {
        query.district = district;
      }
      if (workStatus) {
        query.workStatus = workStatus;
      }
      const result = await ridersCollection.find(query).toArray();
      res.send(result);
    });

    // parcel api----------------------------------------

    // admin related parcel APIs
    // get the parcels by making query with "pending pickup" delivery status
    app.get("/parcels", async (req, res) => {
      const { email, deliveryStatus } = req.query;
      const query = {};

      if (email) {
        query.senderEmail = email;
      }
      if (deliveryStatus) {
        query.deliveryStatus = deliveryStatus;
      }
      const result = await parcelsCollection
        .find(query)
        .sort({ created_at: -1 })
        .toArray();
      res.send(result);
    });

    // assign rider to parcel
    app.patch("/parcels/:id", async (req, res) =>  {
      const { riderId, riderName, riderEmail } = req.body;
      const { id } = req.params;
      const updatedDoc = {
        $set: {
          deliveryStatus: "driver_assigned",
          riderId: riderId,
          riderName: riderName,
          riderEmail: riderEmail,
        },
      };
      const result = await parcelsCollection.updateOne(
        { _id: new ObjectId(id) },
        updatedDoc
      );

      // update rider information

      const riderUpdateDoc = {
        $set: {
          workStatus: "in_delivery",
        },
      };

      const riderResult = await ridersCollection.updateOne(
        { _id: new ObjectId(riderId) },
        riderUpdateDoc
      );
      res.send(riderResult);
    });

    // rider related parcel APIs
    // get parcels for rider
    app.get("/parcels/rider", async (req, res) => {
      const query = {};
      const { riderEmail, deliveryStatus } = req.query;
      if (riderEmail) {
        query.riderEmail = riderEmail;
      }
      if (deliveryStatus !== "parcel_delivered") {
        // query.deliveryStatus = {$in: ['driver_assigned', 'rider_arriving']}
        query.deliveryStatus = { $nin: ["parcel_delivered"] };
      } else {
        query.deliveryStatus = deliveryStatus;
      }
      const result = await parcelsCollection.find(query).toArray();
      res.send(result);
    });

  // get a parcel by id 
    app.get("/parcels/:id", async (req, res) => {
      const id = req.params.id;
      const result = await parcelsCollection.findOne({ _id: new ObjectId(id) });
      res.send(result);
    });

    // update parcel delivery status for rider
    app.patch("/parcels/:id/status", async (req, res) => {
      const { deliveryStatus, riderId } = req.body;
      console.log(req.body.deliveryStatus);
      const id = req.params.id;
      const updatedDoc = {
        $set: {
          deliveryStatus: deliveryStatus,
        },
      };
      const result = await parcelsCollection.updateOne(
        { _id: new ObjectId(id) },
        updatedDoc
      );

      // update rider information

      const riderUpdateDoc = {
        $set: {
          workStatus: "available",
        },
      };

      const riderResult = await ridersCollection.updateOne(
        { _id: new ObjectId(riderId) },
        riderUpdateDoc
      );
      res.send(riderResult);

      res.send(result);
    });
    // create a parcel
    app.post("/parcels", async (req, res) => {
      const parcel = req.body;
      parcel.created_at = new Date();
      const result = await parcelsCollection.insertOne(parcel);
      res.send(result);
    });
    // delete a parcel
    app.delete("/parcels/:id", async (req, res) => {
      const id = req.params.id;
      const result = await parcelsCollection.deleteOne({
        _id: new ObjectId(id),
      });
      res.send(result);
    });

    // payment related apis
    app.post("/create-checkout-session", async (req, res) => {
      const paymentInfo = req.body;
      const amount = parseInt(paymentInfo.cost) * 100;
      const session = await stripe.checkout.sessions.create({
        line_items: [
          {
            // Provide the exact Price ID (for example, price_1234) of the product you want to sell
            price_data: {
              currency: "USD",
              unit_amount: amount,
              product_data: {
                name: paymentInfo.parcelName,
              },
            },
            quantity: 1,
          },
        ],
        customer_email: paymentInfo.senderEmail,
        metadata: {
          parcelId: paymentInfo.parcelId,
          parcelName: paymentInfo.parcelName,
        },
        mode: "payment",
        success_url: `${process.env.SITE_DOMAIN}/dashboard/payment-success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${process.env.SITE_DOMAIN}/dashboard/payment-cancelled?`,
      });
      console.log(session);
      res.send({ url: session.url });
    });

    app.patch("/payment-success", async (req, res) => {
      const sessionId = req.query.session_id;

      // retrieving payment info with session id
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      //   console.log("session retrieve", session);

      const transactionId = session.payment_intent;

      const paymentExist = await paymentCollection.findOne({
        transactionId: transactionId,
      });
      console.log(paymentExist);

      if (paymentExist) {
        return res.send({
          message: "already exists",
          transactionId,
          trackingId: paymentExist.trackingId,
        });
      }

      // generating tracking id and updating payment status
      const trackingId = generateTrackingId();

      if (session.payment_status === "paid") {
        const id = session.metadata.parcelId;
        update = {
          $set: {
            paymentStatus: "paid",
            trackingId: trackingId,
            deliveryStatus: "pending-pickup",
          },
        };

        const result = await parcelsCollection.updateOne(
          { _id: new ObjectId(id) },
          update
        );

        // create payment collection
        const payment = {
          amount: session.amount_total / 100,
          currency: session.currency,
          customerEmail: session.customer_email,
          parcelId: session.metadata.parcelId,
          parcelName: session.metadata.parcelName,
          transactionId: session.payment_intent,
          paymentStatus: session.payment_status,
          paidAt: new Date(),
          trackingId: trackingId,
        };
        if (session.payment_status === "paid") {
          const resultPayment = await paymentCollection.insertOne(payment);

          res.send({
            success: true,
            modifyParcel: result,
            trackingId: trackingId,
            transactionId: session.payment_intent,
            paymentInfo: resultPayment,
          });
        }
      }
      res.send({ success: false });
    });

    // payment related APIs
    app.get("/payments", verifyFBToken, async (req, res) => {
      const email = req.query.email;
      console.log("decoded email", req.decoded_email);
      query = {};
      if (email) {
        query.customerEmail = email;

        // check email
        if (email !== req.decoded_email) {
          return res.status(403).send({ message: "forbidden access" });
        }
      }
      const result = await paymentCollection
        .find(query)
        .sort({ paidAt: -1 })
        .toArray();
      res.send(result);
    });

    // Send a ping to confirm a successful connection
    await client.db("admin").command({ ping: 1 });
    console.log(
      "Pinged your deployment. You successfully connected to MongoDB!"
    );
  } finally {
    // Ensures that the client will close when you finish/error
    // await client.close();
  }
}
run().catch(console.dir);

app.get("/", (req, res) => {
  res.send("zap shift is done!");
});

app.listen(port, () => {
  console.log(`Example app listening on port ${port}`);
});
