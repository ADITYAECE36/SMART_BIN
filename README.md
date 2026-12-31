# SmartBin: IoT Smart Waste Management System

SmartBin monitors how full waste bins are and helps plan collection routes. It combines ESP32 hardware, a cloud backend, web dashboards and a mobile app for drivers.

## Features

- Bin fill-level monitoring with an ultrasonic sensor
- Bin location using GPS
- Data transmission over GPRS
- Admin and supervisor dashboards with maps and charts
- Route optimization using Dijkstra's algorithm
- Driver app with in-app navigation
- Real-time driver tracking on the map
- Driver photo verification

## Hardware

- ESP32 (TTGO T-Call)
- JSN-SR04T ultrasonic sensor
- NEO-M8N GPS module
- SIM800L GPRS module
- 7Semi MAX17048 Fuel Gauge
- Solar Panel
- CN3165 Solar Power Management Module

## Tech Stack

| Part | Technologies |
|---|---|
| Backend | Node.js, Express, MongoDB Atlas, Cloudinary |
| Dashboards | Leaflet, Chart.js |
| Driver app | React Native, MapLibre, OSRM |
| Deployment | AWS EC2, Nginx, PM2, Certbot (SSL), DuckDNS |

## Project Structure

```
firmware/         ESP32 code
backend/          Server file
dashboard/        Admin and supervisor dashboards
dashboard pic/    Screenshot of admin admin and supervisor dashboard 
System file/      Block diagram, dataflow diagram

```

## Screenshots

![Login page](Dashboard_pic/login_page.png)
![Admin dashboard](Dashboard_pic/admin_page.png)
![Supervisor dashboard](Dashboard_pic/Supervisor_page.png)

## Project Resources Link

- [Presentation](https://docs.google.com/presentation/d/1N684aEU6GkAPdJZgTCGI7GZ9Dwvdk3Ys/edit?usp=drive_link&ouid=118441457093452072759&rtpof=true&sd=true)
- [Project report](https://docs.google.com/document/d/1wNtamRM6GZaVYadB__7ytAJDtwi3D3CZ/edit?usp=sharing&ouid=118441457093452072759&rtpof=true&sd=true)
- [Demo video](https://drive.google.com/file/d/1JoJEy0INo_e6va6i7Nus5sSFQRS8aqAj/view?usp=sharing)
- [Live website](https://smart-bin-website.vercel.app/)
- [Download driver app (APK)](https://drive.google.com/file/d/1q-RkpU62F-n0pKFv81EbvlX2l65A8uUF/view?usp=drive_link)

## Team

**Subhashree Sahoo**  
**Aditya Kumar Swain**

B.Tech in Electronics and Communication Engineering  
Centurion University of Technology and Management
2024–2028

## Project Guidance

Developed under the guidance of:

- **Swarna Prabha Jena**
- **Satyasis Mishra**
